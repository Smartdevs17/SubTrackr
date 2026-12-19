import { registerDowngradePlanRoutes } from '../downgrade_plan';

type Handler = (req: any, res: any) => any;

function makeRouter() {
  const routes: Record<string, Handler> = {};
  return {
    routes,
    post(path: string, handler: Handler) {
      routes[`POST ${path}`] = handler;
    },
  };
}

function makeRes() {
  const res: any = {};
  res.statusCode = 200;
  res.headers = {};
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  res.setHeader = (k: string, v: string) => {
    res.headers[k] = v;
  };
  return res;
}

const body = {
  subscriptionId: 'sub_1',
  currentPlanId: 'pro',
  targetPlanId: 'basic',
  effectiveAt: '2026-02-01T00:00:00.000Z',
  reason: 'cost',
  featuresToLose: ['priority-support'],
};

describe('downgrade_plan route', () => {
  it('accepts a valid plan within content-length ceiling', async () => {
    const router = makeRouter();
    const metrics = { increment: jest.fn() };
    const onAccepted = jest.fn();
    registerDowngradePlanRoutes(router, { metrics, onAccepted, policy: { maxContentLengthBytes: 2048 } });

    const raw = JSON.stringify(body);
    const res = makeRes();
    await router.routes['POST /downgrade-plan'](
      { headers: { 'content-length': String(Buffer.byteLength(raw)) }, body, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
      res,
    );

    expect(res.statusCode).toBe(202);
    expect(res.body.data.status).toBe('accepted');
    expect(onAccepted).toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith('downgrade_plan.accepted_total', 1);
  });

  it('rejects missing/oversized content length and oversized fields', async () => {
    const router = makeRouter();
    registerDowngradePlanRoutes(router, { policy: { maxContentLengthBytes: 50, requireContentLength: true } });

    const missing = makeRes();
    await router.routes['POST /downgrade-plan']({ headers: {}, body, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }, missing);
    expect(missing.statusCode).toBe(411);
    expect(missing.body.error.code).toBe('CONTENT_LENGTH_REQUIRED');

    const big = makeRes();
    await router.routes['POST /downgrade-plan']({ headers: { 'content-length': '999' }, body, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }, big);
    expect(big.statusCode).toBe(413);
    expect(big.body.error.code).toBe('CONTENT_LENGTH_EXCEEDED');

    const hugeReason = makeRes();
    const hugeBody = { ...body, reason: 'x'.repeat(2000) };
    const raw = JSON.stringify(hugeBody);
    await router.routes['POST /downgrade-plan']({ headers: { 'content-length': String(Buffer.byteLength(raw)) }, body: hugeBody, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }, hugeReason);
    expect(hugeReason.statusCode).toBe(413);
  });

  it('rejects invalid payloads', async () => {
    const router = makeRouter();
    registerDowngradePlanRoutes(router, { policy: { requireContentLength: false } });
    const res = makeRes();
    await router.routes['POST /downgrade-plan']({ headers: {}, body: { ...body, targetPlanId: 'pro' }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INPUT');
  });
});

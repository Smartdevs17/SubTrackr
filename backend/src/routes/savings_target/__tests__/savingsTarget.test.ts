import { registerSavingsTargetRoutes } from '../index';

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

const policy = {
  allowedAudiences: ['savings-api'],
  allowedOrigins: ['https://app.subtrackr.test'],
};

describe('savings_target route', () => {
  it('accepts valid request with matching audience/origin claims', async () => {
    const router = makeRouter();
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const onAccepted = jest.fn();
    registerSavingsTargetRoutes(router, { policy, metrics, logger, onAccepted });

    const res = makeRes();
    await router.routes['POST /savings-targets'](
      {
        headers: { origin: 'https://app.subtrackr.test' },
        body: {
          targetId: 't1',
          userId: 'u1',
          amountCents: 5000,
          currency: 'usd',
          claims: { audience: 'savings-api', origin: 'https://app.subtrackr.test' },
        },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      res,
    );

    expect(res.statusCode).toBe(201);
    expect(res.body.data.verifiedClaims).toEqual({ audience: 'savings-api', origin: 'https://app.subtrackr.test' });
    expect(onAccepted).toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith('savings_target.accepted_total', 1);
  });

  it('rejects missing/invalid audience or origin', async () => {
    const router = makeRouter();
    registerSavingsTargetRoutes(router, { policy });

    const missingAud = makeRes();
    await router.routes['POST /savings-targets'](
      { headers: { origin: 'https://app.subtrackr.test' }, body: { targetId: 't1', userId: 'u1', amountCents: 1, currency: 'USD', claims: { origin: 'https://app.subtrackr.test' } }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
      missingAud,
    );
    expect(missingAud.statusCode).toBe(403);
    expect(missingAud.body.error.code).toBe('MISSING_AUDIENCE');

    const badOrigin = makeRes();
    await router.routes['POST /savings-targets'](
      { headers: { origin: 'https://evil.test' }, body: { targetId: 't1', userId: 'u1', amountCents: 1, currency: 'USD', claims: { audience: 'savings-api', origin: 'https://evil.test' } }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
      badOrigin,
    );
    expect(badOrigin.statusCode).toBe(403);
    expect(badOrigin.body.error.code).toBe('INVALID_ORIGIN');
  });

  it('rejects malformed body', async () => {
    const router = makeRouter();
    registerSavingsTargetRoutes(router, { policy });
    const res = makeRes();
    await router.routes['POST /savings-targets']({ headers: {}, body: { nope: true }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INPUT');
  });
});

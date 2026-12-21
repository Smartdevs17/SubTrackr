import { createSnoozeToken, hashSnoozeToken } from '../../../../ml-service/app/snooze_token';
import { createSnoozeTokenClient } from '../../../../apps/web/app/snooze_token';
import {
  createMemoryRateLimitStore,
  createMemoryRedemptionStore,
  registerSnoozeTokenRoutes,
  type ApplySnoozeInput,
  type SnoozeRouteEvent,
  type SnoozeRouteRequest,
  type SnoozeTokenRouteOptions,
} from '../snooze_token';

type Handler = (req: SnoozeRouteRequest, res: any) => Promise<void>;

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const NOW_S = NOW / 1000;
const HOUR_S = 3600;
const SECRET = 'route-test-snooze-secret';

function makeRouter() {
  const routes: Record<string, Handler> = {};
  return {
    routes,
    post(path: string, handler: Handler) {
      routes[path] = handler;
    },
  };
}

function makeRes() {
  const res: any = { statusCode: 200, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
  };
  res.setHeader = (name: string, value: string) => {
    res.headers[name] = value;
  };
  return res;
}

function makeLog() {
  return { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
}

let nonceCounter = 0;
function tokenFor(
  overrides: Partial<{ userId: string; scope: string; reason: string }> = {},
  ttlSeconds = 24 * HOUR_S
): string {
  nonceCounter += 1;
  return createSnoozeToken({ userId: 'user-1', scope: 'renewal-reminders', ...overrides }, SECRET, {
    now: () => NOW,
    ttlSeconds,
    nonce: `nonce-${nonceCounter}`,
  });
}

function setup(overrides: Partial<SnoozeTokenRouteOptions> = {}) {
  let clock = NOW;
  const applied: ApplySnoozeInput[] = [];
  const events: SnoozeRouteEvent[] = [];
  const router = makeRouter();
  const api = registerSnoozeTokenRoutes(router, {
    secret: SECRET,
    applySnooze: (input) => {
      applied.push(input);
    },
    now: () => clock,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  const log = makeLog();
  async function call(
    route: 'preview' | 'redeem',
    { token, body, ip = '203.0.113.7', user }: { token?: string; body?: unknown; ip?: string; user?: { id: string } } = {}
  ) {
    const res = makeRes();
    await router.routes[`/snooze-tokens/${route}`](
      {
        headers: token === undefined ? {} : { 'x-snooze-token': token },
        ip,
        body,
        ...(user ? { user } : {}),
        log,
      },
      res
    );
    return res;
  }
  return {
    api,
    call,
    applied,
    events,
    log,
    router,
    advance(ms: number) {
      clock += ms;
    },
  };
}

describe('snooze token routes: preview', () => {
  it('describes a valid token without applying it', async () => {
    const t = setup();
    const token = tokenFor({ reason: 'sms:PAUSE' });
    const res = await t.call('preview', { token });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      data: {
        scope: 'renewal-reminders',
        expiresAt: NOW_S + 24 * HOUR_S,
        reason: 'sms:PAUSE',
        redeemed: false,
      },
    });
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(t.applied).toHaveLength(0);
  });

  it('reports a token that was already redeemed', async () => {
    const t = setup();
    const token = tokenFor();
    await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    const res = await t.call('preview', { token });
    expect(res.body.data).toMatchObject({ redeemed: true, snoozedUntil: NOW_S + 24 * HOUR_S });
  });
});

describe('snooze token routes: redeem with signed intent', () => {
  it('applies the snooze once with the signed claims', async () => {
    const t = setup();
    const token = tokenFor({ reason: 'email:footer' });
    const res = await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      data: { scope: 'renewal-reminders', snoozedUntil: NOW_S + 24 * HOUR_S, replayed: false },
    });
    expect(t.applied).toEqual([
      {
        userId: 'user-1',
        scope: 'renewal-reminders',
        snoozeUntil: NOW_S + 24 * HOUR_S,
        reason: 'email:footer',
        tokenHash: hashSnoozeToken(token),
      },
    ]);
  });

  it('lets the client shorten the snooze but never extend it', async () => {
    const t = setup();
    const shorter = await t.call('redeem', {
      token: tokenFor(),
      body: { scope: 'renewal-reminders', snoozeUntil: NOW_S + HOUR_S },
    });
    expect(shorter.body.data.snoozedUntil).toBe(NOW_S + HOUR_S);

    const longer = await t.call('redeem', {
      token: tokenFor(),
      body: { scope: 'renewal-reminders', snoozeUntil: NOW_S + 48 * HOUR_S },
    });
    expect(longer.statusCode).toBe(403);
    expect(longer.body.error.code).toBe('SNOOZE_INTENT_MISMATCH');
  });

  it('rejects a token used for another scope or another signed-in user', async () => {
    const t = setup();
    const token = tokenFor();
    const scope = await t.call('redeem', { token, body: { scope: 'billing-alerts' } });
    expect([scope.statusCode, scope.body.error.code]).toEqual([403, 'SNOOZE_INTENT_MISMATCH']);

    const user = await t.call('redeem', {
      token,
      body: { scope: 'renewal-reminders' },
      user: { id: 'user-2' },
    });
    expect([user.statusCode, user.body.error.code]).toEqual([403, 'SNOOZE_INTENT_MISMATCH']);

    const owner = await t.call('redeem', {
      token,
      body: { scope: 'renewal-reminders' },
      user: { id: 'user-1' },
    });
    expect(owner.statusCode).toBe(200);
    expect(t.applied).toHaveLength(1);
  });

  it.each([
    ['a missing body', undefined],
    ['an array', [{ scope: 'renewal-reminders' }]],
    ['an unknown field', { scope: 'renewal-reminders', userId: 'user-9' }],
    ['a prototype key', JSON.parse('{"scope":"renewal-reminders","__proto__":{"x":1}}')],
    ['an empty scope', { scope: '' }],
    ['an overlong scope', { scope: 's'.repeat(65) }],
    ['a past snoozeUntil', { scope: 'renewal-reminders', snoozeUntil: NOW_S - 1 }],
    ['a fractional snoozeUntil', { scope: 'renewal-reminders', snoozeUntil: NOW_S + 0.5 }],
    ['a string snoozeUntil', { scope: 'renewal-reminders', snoozeUntil: String(NOW_S + 60) }],
  ])('rejects %s as SNOOZE_INTENT_INVALID', async (_name, body) => {
    const t = setup();
    const res = await t.call('redeem', { token: tokenFor(), body });
    expect([res.statusCode, res.body.error.code]).toEqual([400, 'SNOOZE_INTENT_INVALID']);
    expect(t.applied).toHaveLength(0);
  });

  it('maps token failures to 401/403', async () => {
    const t = setup();
    const good = tokenFor();
    const cases: Array<[string | undefined, number, string]> = [
      [undefined, 401, 'SNOOZE_TOKEN_MISSING'],
      ['not-a-token', 401, 'SNOOZE_TOKEN_INVALID'],
      [`${good.split('.')[0]}.AAAA`, 401, 'SNOOZE_TOKEN_INVALID'],
      [
        createSnoozeToken({ userId: 'user-1', scope: 'renewal-reminders' }, 'another-secret', {
          now: () => NOW,
        }),
        401,
        'SNOOZE_TOKEN_INVALID',
      ],
    ];
    for (const [token, status, code] of cases) {
      const res = await t.call('preview', { token });
      expect([res.statusCode, res.body.error?.code]).toEqual([status, code]);
    }
    const expiring = tokenFor({}, 60);
    t.advance(2 * 60 * 1000);
    const expired = await t.call('preview', { token: expiring });
    expect([expired.statusCode, expired.body.error.code]).toEqual([403, 'SNOOZE_TOKEN_FORBIDDEN']);
  });

  it('replays an already-redeemed token without applying it again', async () => {
    const t = setup();
    const token = tokenFor();
    await t.call('redeem', { token, body: { scope: 'renewal-reminders', snoozeUntil: NOW_S + 600 } });
    const replay = await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    expect(replay.statusCode).toBe(200);
    expect(replay.body.data).toEqual({
      scope: 'renewal-reminders',
      snoozedUntil: NOW_S + 600,
      replayed: true,
    });
    expect(t.applied).toHaveLength(1);
    expect(t.api.getMetrics()).toMatchObject({ redeemed: 1, replayed: 1 });
  });

  it('rejects a concurrent redemption of the same token', async () => {
    let finish: () => void = () => undefined;
    const t = setup({
      applySnooze: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    });
    const token = tokenFor();
    const first = t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    const second = await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    expect([second.statusCode, second.body.error.code]).toEqual([409, 'SNOOZE_IN_PROGRESS']);
    finish();
    expect((await first).statusCode).toBe(200);
    const third = await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    expect(third.body.data.replayed).toBe(true);
  });

  it('releases the token when the snooze cannot be stored, so the user can retry', async () => {
    let attempts = 0;
    const t = setup({
      applySnooze: () => {
        attempts += 1;
        if (attempts === 1) throw new Error('db down');
      },
    });
    const token = tokenFor();
    const failed = await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    expect([failed.statusCode, failed.body.error.code]).toEqual([500, 'INTERNAL_ERROR']);
    expect(failed.body.error.message).not.toContain('db down');
    expect(t.log.error).toHaveBeenCalledWith(
      'snooze_token.route.failed',
      expect.objectContaining({ error: 'db down' })
    );
    const retry = await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    expect(retry.body.data).toMatchObject({ replayed: false });
  });

  it('fails closed when the redemption store is full', async () => {
    const t = setup({ redemptionStore: createMemoryRedemptionStore(1) });
    await t.call('redeem', { token: tokenFor(), body: { scope: 'renewal-reminders' } });
    const res = await t.call('redeem', { token: tokenFor(), body: { scope: 'renewal-reminders' } });
    expect([res.statusCode, res.body.error.code]).toEqual([503, 'SNOOZE_UNAVAILABLE']);
  });
});

describe('snooze token routes: rate limiting', () => {
  it('locks out an IP after repeated failed verifications, even for valid tokens', async () => {
    const t = setup();
    for (let i = 0; i < 5; i += 1) {
      expect((await t.call('preview', { token: `bad${i}.sig` })).statusCode).toBe(401);
    }
    const locked = await t.call('preview', { token: tokenFor() });
    expect([locked.statusCode, locked.body.error.code]).toEqual([429, 'RATE_LIMIT_EXCEEDED']);
    expect(Number(locked.headers['Retry-After'])).toBeGreaterThan(0);
    expect(Number(locked.headers['Retry-After'])).toBeLessThanOrEqual(15 * 60);

    // Other clients are unaffected.
    expect((await t.call('preview', { token: tokenFor(), ip: '198.51.100.2' })).statusCode).toBe(200);

    t.advance(15 * 60 * 1000);
    expect((await t.call('preview', { token: tokenFor() })).statusCode).toBe(200);
    expect(t.api.getMetrics().throttledByLimit).toEqual({ failuresPerIp: 1 });
  });

  it('limits total requests per IP', async () => {
    const t = setup({ limits: { perIp: { limit: 3, windowMs: 60_000 } } });
    for (let i = 0; i < 3; i += 1) {
      expect((await t.call('preview', { token: tokenFor() })).statusCode).toBe(200);
    }
    const res = await t.call('preview', { token: tokenFor() });
    expect(res.statusCode).toBe(429);
    expect(res.headers['Retry-After']).toBe('60');
  });

  it('limits attempts per token across IPs', async () => {
    const t = setup({ limits: { perToken: { limit: 2, windowMs: 60_000 } } });
    const token = tokenFor();
    expect((await t.call('preview', { token, ip: '192.0.2.1' })).statusCode).toBe(200);
    expect((await t.call('preview', { token, ip: '192.0.2.2' })).statusCode).toBe(200);
    expect((await t.call('preview', { token, ip: '192.0.2.3' })).statusCode).toBe(429);
  });

  it('limits redemptions per user and does not burn the token when throttled', async () => {
    const t = setup({ limits: { redeemsPerUser: { limit: 1, windowMs: 60_000 } } });
    expect(
      (await t.call('redeem', { token: tokenFor(), body: { scope: 'renewal-reminders' } })).statusCode
    ).toBe(200);
    const second = tokenFor();
    const throttled = await t.call('redeem', { token: second, body: { scope: 'renewal-reminders' } });
    expect([throttled.statusCode, throttled.body.error.code]).toEqual([429, 'RATE_LIMIT_EXCEEDED']);
    t.advance(60_000);
    const later = await t.call('redeem', { token: second, body: { scope: 'renewal-reminders' } });
    expect(later.body.data).toMatchObject({ replayed: false });
    expect(t.applied).toHaveLength(2);
  });

  it('bounds the memory used by the default rate limit store', () => {
    const store = createMemoryRateLimitStore(3);
    for (let i = 0; i < 10; i += 1) store.hit(`k${i}`, 60_000, NOW);
    expect(store.peek('k0', 60_000, NOW).count).toBe(0);
    expect(store.peek('k9', 60_000, NOW).count).toBe(1);
  });
});

describe('snooze token routes: observability and setup', () => {
  it('emits events and counters without raw tokens or IP addresses', async () => {
    const t = setup();
    const token = tokenFor();
    await t.call('preview', { token });
    await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    await t.call('redeem', { token, body: { scope: 'renewal-reminders' } });
    await t.call('preview', { token: 'bad.sig' });

    expect(t.events.map((event) => event.type)).toEqual([
      'previewed',
      'redeemed',
      'replayed',
      'rejected',
    ]);
    expect(t.events[1]).toMatchObject({
      route: 'redeem',
      scope: 'renewal-reminders',
      tokenHash: hashSnoozeToken(token),
      at: new Date(NOW).toISOString(),
    });
    expect(t.api.getMetrics()).toEqual({
      previewed: 1,
      redeemed: 1,
      replayed: 1,
      rejected: 1,
      throttled: 0,
      rejectedByCode: { SNOOZE_TOKEN_INVALID: 1 },
      throttledByLimit: {},
    });

    const logged = JSON.stringify([t.events, t.log.info.mock.calls, t.log.warn.mock.calls]);
    expect(logged).not.toContain(token);
    expect(logged).not.toContain('203.0.113.7');

    t.api.resetMetrics();
    expect(t.api.getMetrics().previewed).toBe(0);
  });

  it('refuses to register without a secret, an apply function or sane limits', () => {
    const router = makeRouter();
    const applySnooze = jest.fn();
    expect(() => registerSnoozeTokenRoutes(router, { secret: '', applySnooze })).toThrow(/secret/);
    expect(() => registerSnoozeTokenRoutes(router, { secret: SECRET } as never)).toThrow(/applySnooze/);
    expect(() =>
      registerSnoozeTokenRoutes(router, {
        secret: SECRET,
        applySnooze,
        limits: { perIp: { limit: 0, windowMs: 1000 } },
      })
    ).toThrow(/perIp/);
  });
});

describe('web client against the real routes', () => {
  it('previews and redeems a link end to end', async () => {
    const t = setup();
    const fetch = async (url: string, init: { headers: Record<string, string>; body: string }) => {
      const res = makeRes();
      await t.router.routes[new URL(url).pathname]({
        headers: init.headers,
        ip: '203.0.113.7',
        body: JSON.parse(init.body),
      }, res);
      return {
        status: res.statusCode,
        headers: {
          get: (name: string) =>
            Object.entries(res.headers as Record<string, string>).find(
              ([key]) => key.toLowerCase() === name.toLowerCase()
            )?.[1] ?? null,
        },
        json: async () => res.body,
      };
    };
    const client = createSnoozeTokenClient({ baseUrl: 'https://api.example.test/snooze-tokens/', fetch });
    const token = tokenFor();

    const preview = await client.preview(token);
    expect(preview).toMatchObject({ ok: true, data: { scope: 'renewal-reminders', redeemed: false } });
    const redeemed = await client.redeem(token, { scope: 'renewal-reminders' });
    expect(redeemed).toEqual({
      ok: true,
      data: { scope: 'renewal-reminders', snoozedUntil: NOW_S + 24 * HOUR_S, replayed: false },
    });
    const wrongScope = await client.redeem(tokenFor(), { scope: 'billing-alerts' });
    expect(wrongScope).toMatchObject({ ok: false, code: 'SNOOZE_INTENT_MISMATCH', status: 403 });
  });
});

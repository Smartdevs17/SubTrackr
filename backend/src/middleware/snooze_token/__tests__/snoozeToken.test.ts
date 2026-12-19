import type { NextFunction, Request, Response } from 'express';
import {
  createSnoozeToken,
  hashSnoozeToken,
  isSnoozeActive,
  SnoozeTokenError,
  tryVerifySnoozeToken,
  verifySnoozeToken,
} from '../../../../../ml-service/app/snooze_token';
import {
  createSnoozeTokenMiddleware,
  getSnoozeContext,
  SNOOZE_TOKEN_HEADER,
  type SnoozeTokenEvent,
} from '../index';

const NOW = 1_700_000_000_000;
const SECRET = 'unit-test-secret';

function requestWith(headers: Record<string, string> = {}): Request {
  return { headers, method: 'POST', path: '/notifications' } as unknown as Request;
}

function responseDouble(): Response & { payload: unknown } {
  const headers: Record<string, string> = {};
  const res = {
    payload: undefined as unknown,
    headers,
    setHeader: jest.fn((key: string, value: string) => {
      headers[key] = value;
    }),
    status: jest.fn(() => res),
    json: jest.fn((payload: unknown) => {
      res.payload = payload;
      return res;
    }),
  };
  return res as unknown as Response & { payload: unknown };
}

function tokenFor(overrides: Partial<{ userId: string; scope: string; reason: string }> = {}): string {
  return createSnoozeToken(
    { userId: 'user-1', scope: 'notifications', ...overrides },
    SECRET,
    { now: () => NOW, ttlSeconds: 3600, nonce: 'fixed-nonce' },
  );
}

describe('snooze token core', () => {
  it('round-trips a signed token and reports an active snooze', () => {
    const token = tokenFor({ reason: 'sms:PAUSE' });
    const payload = verifySnoozeToken(token, SECRET, { now: NOW + 1000 });

    expect(payload.userId).toBe('user-1');
    expect(payload.scope).toBe('notifications');
    expect(payload.reason).toBe('sms:PAUSE');
    expect(payload.expiresAt).toBe(payload.issuedAt + 3600);
    expect(isSnoozeActive(payload, NOW + 1000)).toBe(true);
    expect(isSnoozeActive(payload, payload.expiresAt * 1000)).toBe(false);
  });

  it('rejects tampering, wrong secrets, expiry and scope confusion', () => {
    const token = tokenFor();
    const tampered = `${token.slice(0, -2)}aa`;

    expect(() => verifySnoozeToken(tampered, SECRET, { now: NOW })).toThrow(SnoozeTokenError);
    expect(() => verifySnoozeToken(token, 'other-secret', { now: NOW })).toThrow(
      expect.objectContaining({ code: 'INVALID_SIGNATURE' }),
    );
    expect(() => verifySnoozeToken(token, SECRET, { now: NOW + 4_000_000 })).toThrow(
      expect.objectContaining({ code: 'EXPIRED' }),
    );
    expect(() =>
      verifySnoozeToken(token, SECRET, { now: NOW, expectedScope: 'billing' }),
    ).toThrow(expect.objectContaining({ code: 'SCOPE_MISMATCH' }));
    expect(() =>
      verifySnoozeToken(token, SECRET, { now: NOW, expectedUserId: 'user-2' }),
    ).toThrow(expect.objectContaining({ code: 'SUBJECT_MISMATCH' }));
  });

  it('enforces lifetime limits and returns a discriminated verification result', () => {
    const longLived = createSnoozeToken(
      { userId: 'user-1', scope: 'notifications' },
      SECRET,
      { now: () => NOW, ttlSeconds: 10 * 24 * 60 * 60 },
    );
    expect(
      tryVerifySnoozeToken(longLived, SECRET, { now: NOW, maxAgeSeconds: 7 * 24 * 60 * 60 }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_PAYLOAD' } });
    expect(tryVerifySnoozeToken('not-a-token', SECRET)).toMatchObject({
      ok: false,
      error: { code: 'MALFORMED' },
    });
    expect(hashSnoozeToken(tokenFor())).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('snooze token middleware', () => {
  it('attaches verified context and emits telemetry', async () => {
    const events: SnoozeTokenEvent[] = [];
    const middleware = createSnoozeTokenMiddleware({
      secret: SECRET,
      expectedScope: 'notifications',
      now: NOW,
      onEvent: (event) => events.push(event),
    });
    const req = requestWith({ [SNOOZE_TOKEN_HEADER]: tokenFor() });
    const res = responseDouble();
    const next = jest.fn() as unknown as NextFunction;

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(getSnoozeContext(req)?.payload.userId).toBe('user-1');
    expect(res.headers['X-Snooze-Active']).toBe('true');
    expect(events[0]).toMatchObject({ type: 'verified', scope: 'notifications' });
    expect(middleware.getMetrics()).toMatchObject({ verified: 1, rejected: 0 });
  });

  it('rejects missing, invalid, expired and misconfigured tokens', async () => {
    const middleware = createSnoozeTokenMiddleware({ secret: SECRET, now: NOW });
    const cases: Array<[Record<string, string>, number, string]> = [
      [{}, 401, 'SNOOZE_TOKEN_MISSING'],
      [{ [SNOOZE_TOKEN_HEADER]: 'bad.token' }, 401, 'SNOOZE_TOKEN_INVALID'],
      [{ [SNOOZE_TOKEN_HEADER]: tokenFor() }, 403, 'SNOOZE_TOKEN_FORBIDDEN'],
    ];

    for (const [headers, status, code] of cases) {
      const res = responseDouble();
      const next = jest.fn() as unknown as NextFunction;
      const verifyNow = status === 403 ? NOW + 4_000_000 : NOW;
      const active = createSnoozeTokenMiddleware({ secret: SECRET, now: verifyNow });
      await (status === 403 ? active : middleware)(requestWith(headers), res, next);
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.payload).toMatchObject({ success: false, error: { code } });
      expect(next).not.toHaveBeenCalled();
    }

    const broken = createSnoozeTokenMiddleware({ secret: '', now: NOW });
    const res = responseDouble();
    await broken(requestWith({ [SNOOZE_TOKEN_HEADER]: tokenFor() }), res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.payload).toMatchObject({ error: { code: 'SNOOZE_TOKEN_CONFIG_ERROR' } });
  });

  it('supports optional mode and per-request secrets', async () => {
    const optional = createSnoozeTokenMiddleware({ secret: SECRET, optional: true });
    const res = responseDouble();
    const next = jest.fn() as unknown as NextFunction;
    await optional(requestWith(), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(optional.getMetrics().passthrough).toBe(1);

    const scoped = createSnoozeTokenMiddleware({
      secret: (req) => `tenant:${req.headers['x-tenant-id']}`,
      now: NOW,
    });
    const tenantToken = createSnoozeToken(
      { userId: 'user-1', scope: 'notifications' },
      'tenant:acme',
      { now: () => NOW, ttlSeconds: 3600 },
    );
    const scopedRes = responseDouble();
    const scopedNext = jest.fn() as unknown as NextFunction;
    await scoped(
      requestWith({
        [SNOOZE_TOKEN_HEADER]: tenantToken,
        'x-tenant-id': 'acme',
      }),
      scopedRes,
      scopedNext,
    );
    expect(scopedNext).toHaveBeenCalledTimes(1);
  });
});

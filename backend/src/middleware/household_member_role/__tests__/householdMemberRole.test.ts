import type { NextFunction, Request, Response } from 'express';
import {
  buildAbuseReportIntakeFromRequest,
  createHouseholdMemberRoleMiddleware,
  getHouseholdRoleContext,
  HOUSEHOLD_ID_HEADER,
} from '../index';

function requestWith( partial: {
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
  user?: { id: string };
  params?: Record<string, string>;
} = {}): Request {
  return {
    headers: partial.headers ?? {},
    body: partial.body ?? {},
    user: partial.user,
    params: partial.params ?? {},
    method: 'POST',
    path: '/abuse-reports',
  } as unknown as Request;
}

function responseDouble(): Response & { payload: unknown; headers: Record<string, string> } {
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
  return res as unknown as Response & { payload: unknown; headers: Record<string, string> };
}

describe('household member role middleware', () => {
  it('attaches verified role context for allowed members', async () => {
    const middleware = createHouseholdMemberRoleMiddleware({
      source: {
        async findMembership() {
          return { userId: 'user-1', householdId: 'hh-1', role: 'admin' };
        },
      },
    });
    const req = requestWith({
      user: { id: 'user-1' },
      headers: { [HOUSEHOLD_ID_HEADER]: 'hh-1' },
      body: {
        subject: 'Spam invite',
        description: 'Repeated harassment via invites',
        category: 'safety',
        idempotencyKey: 'idem-9',
      },
    });
    const res = responseDouble();
    const next = jest.fn() as unknown as NextFunction;

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(getHouseholdRoleContext(req)).toEqual({
      householdId: 'hh-1',
      role: 'admin',
      userId: 'user-1',
    });
    expect(res.headers['X-Household-Role']).toBe('admin');
    expect(buildAbuseReportIntakeFromRequest(req)).toMatchObject({
      reporterId: 'user-1',
      householdId: 'hh-1',
      subject: 'Spam invite',
    });
    expect(middleware.getMetrics().allowed).toBe(1);
  });

  it('rejects missing identity and denied roles', async () => {
    const middleware = createHouseholdMemberRoleMiddleware({
      source: {
        async findMembership() {
          return { userId: 'user-1', householdId: 'hh-1', role: 'viewer' };
        },
      },
    });

    const missing = responseDouble();
    await middleware(requestWith(), missing, jest.fn());
    expect(missing.status).toHaveBeenCalledWith(400);

    const denied = responseDouble();
    const next = jest.fn() as unknown as NextFunction;
    await middleware(
      requestWith({ user: { id: 'user-1' }, headers: { [HOUSEHOLD_ID_HEADER]: 'hh-1' } }),
      denied,
      next,
    );
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(denied.payload).toMatchObject({
      success: false,
      error: { code: 'HOUSEHOLD_ROLE_ROLE_DENIED' },
    });
    expect(next).not.toHaveBeenCalled();
  });
});

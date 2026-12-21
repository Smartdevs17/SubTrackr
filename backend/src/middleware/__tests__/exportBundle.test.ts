import type { NextFunction, Request, Response } from 'express';
import { ExportStepUpGate } from '../../prisma/export_bundle';
import {
  createExportBundleStepUpMiddleware,
  encodeStepUpProof,
  EXPORT_STEP_UP_HEADER,
  getExportBundleStepUpContext,
  type ExportBundleMiddlewareEvent,
} from '../export_bundle';

const NOW = 1_700_000_000_000;
const SECRET = 'export-bundle-middleware-secret';

function proofFor(overrides: { userId?: string; nonce?: string } = {}) {
  const gate = new ExportStepUpGate({ secret: SECRET, now: NOW });
  return gate.issue(
    { userId: overrides.userId ?? 'user-1', credentialId: 'credential-1' },
    { nonce: overrides.nonce ?? 'nonce-000000000001' },
  );
}

function requestWith(token?: string, userId?: string): Request {
  const headers: Record<string, string> = {};
  if (token) headers[EXPORT_STEP_UP_HEADER] = token;
  return {
    headers,
    method: 'POST',
    path: '/export-bundle',
    user: userId ? { id: userId } : undefined,
  } as unknown as Request & { user?: { id?: string } };
}

function responseDouble(): Response & { headers: Record<string, string>; payload: unknown } {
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
  return res as unknown as Response & { headers: Record<string, string>; payload: unknown };
}

describe('export bundle step-up middleware', () => {
  it('allows a verified proof and attaches its context and telemetry', async () => {
    const events: ExportBundleMiddlewareEvent[] = [];
    const middleware = createExportBundleStepUpMiddleware({
      secret: SECRET,
      now: NOW,
      onEvent: (event) => events.push(event),
    });
    const req = requestWith(encodeStepUpProof(proofFor()), 'user-1');
    const res = responseDouble();
    const next = jest.fn() as unknown as NextFunction;

    await middleware(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(getExportBundleStepUpContext(req)).toMatchObject({
      userId: 'user-1',
      credentialId: 'credential-1',
      scope: 'export_bundle:read',
    });
    expect(res.headers['X-Export-Step-Up']).toBe('verified');
    expect(events[0]).toMatchObject({ type: 'verified', userId: 'user-1' });
    expect(middleware.getMetrics()).toMatchObject({ verified: 1, rejected: 0 });
  });

  it('rejects missing and malformed proofs', async () => {
    const middleware = createExportBundleStepUpMiddleware({ secret: SECRET, now: NOW });
    const missingRes = responseDouble();
    const missingNext = jest.fn() as unknown as NextFunction;
    await middleware(requestWith(undefined, 'user-1'), missingRes, missingNext);

    expect(missingRes.status).toHaveBeenCalledWith(401);
    expect(missingRes.payload).toMatchObject({ error: { code: 'EXPORT_STEP_UP_MISSING' } });
    expect(missingNext).not.toHaveBeenCalled();

    const malformedRes = responseDouble();
    await middleware(
      requestWith('bad-token', 'user-1'),
      malformedRes,
      jest.fn() as unknown as NextFunction,
    );
    expect(malformedRes.status).toHaveBeenCalledWith(401);
    expect(malformedRes.payload).toMatchObject({ error: { code: 'EXPORT_STEP_UP_INVALID' } });
    expect(middleware.getMetrics()).toMatchObject({ missing: 1, rejected: 1 });
  });

  it('binds the proof to the authenticated user', async () => {
    const middleware = createExportBundleStepUpMiddleware({ secret: SECRET, now: NOW });
    const res = responseDouble();
    const next = jest.fn() as unknown as NextFunction;
    await middleware(requestWith(encodeStepUpProof(proofFor()), 'user-2'), res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.payload).toMatchObject({ error: { code: 'EXPORT_STEP_UP_FORBIDDEN' } });
    expect(next).not.toHaveBeenCalled();
  });

  it('blocks replay of a used proof', async () => {
    const middleware = createExportBundleStepUpMiddleware({ secret: SECRET, now: NOW });
    const token = encodeStepUpProof(proofFor({ nonce: 'nonce-000000000002' }));
    await middleware(
      requestWith(token, 'user-1'),
      responseDouble(),
      jest.fn() as unknown as NextFunction,
    );

    const replayRes = responseDouble();
    const replayNext = jest.fn() as unknown as NextFunction;
    await middleware(requestWith(token, 'user-1'), replayRes, replayNext);

    expect(replayRes.status).toHaveBeenCalledWith(403);
    expect(replayRes.payload).toMatchObject({ error: { code: 'EXPORT_STEP_UP_FORBIDDEN' } });
    expect(replayNext).not.toHaveBeenCalled();
    expect(middleware.getMetrics()).toMatchObject({ verified: 1, replayBlocked: 1 });
  });

  it('supports optional mode and fails closed without a subject', async () => {
    const optional = createExportBundleStepUpMiddleware({
      secret: SECRET,
      now: NOW,
      optional: true,
    });
    const optionalRes = responseDouble();
    const optionalNext = jest.fn() as unknown as NextFunction;
    await optional(requestWith(), undefined, optionalNext);

    expect(optionalNext).toHaveBeenCalledTimes(1);
    expect(optional.getMetrics().passthrough).toBe(1);

    const strict = createExportBundleStepUpMiddleware({ secret: SECRET, now: NOW });
    const res = responseDouble();
    await strict(
      requestWith(encodeStepUpProof(proofFor())),
      res,
      jest.fn() as unknown as NextFunction,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.payload).toMatchObject({ error: { code: 'EXPORT_STEP_UP_FORBIDDEN' } });
  });
});

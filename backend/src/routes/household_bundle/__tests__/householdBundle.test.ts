import { EventEmitter } from 'events';
import {
  createHouseholdBundleRouter,
  type HouseholdBundleResponse,
  type HouseholdBundleRouteEvent,
} from '../index';

type RouteRequest = Parameters<ReturnType<typeof createHouseholdBundleRouter>['handle']>[0];

function validBundle() {
  return {
    householdId: 'household-1',
    ownerId: 'user-1',
    members: [
      { id: 'user-1', role: 'owner' },
      { id: 'user-2', role: 'member' },
    ],
    currency: 'USD',
  };
}

function request(
  headers: Record<string, string | string[]>,
  method = 'POST',
): RouteRequest & EventEmitter {
  return Object.assign(new EventEmitter(), { headers, method }) as RouteRequest & EventEmitter;
}

function responseDouble(): HouseholdBundleResponse & {
  headers: Record<string, string>;
  payload: unknown;
  status: jest.Mock;
} {
  const headers: Record<string, string> = {};
  const res = {
    headers,
    payload: undefined as unknown,
    setHeader: jest.fn((key: string, value: string) => {
      headers[key] = value;
    }),
    status: jest.fn((code: number) => res),
    json: jest.fn((payload: unknown) => {
      res.payload = payload;
      return res;
    }),
  };
  return res as unknown as HouseholdBundleResponse & {
    headers: Record<string, string>;
    payload: unknown;
    status: jest.Mock;
  };
}

function errorCode(res: { payload: unknown }): string | undefined {
  const payload = res.payload as { error?: { code?: string } } | undefined;
  return payload?.error?.code;
}

describe('household bundle route', () => {
  it('accepts a bounded bundle and emits observability data', async () => {
    const body = Buffer.from(JSON.stringify(validBundle()));
    const req = request({ 'content-length': String(body.length) });
    const res = responseDouble();
    const onBundle = jest.fn();
    const events: HouseholdBundleRouteEvent[] = [];
    const router = createHouseholdBundleRouter({
      onBundle,
      onEvent: (event) => events.push(event),
    });

    const handled = router.handle(req, res);
    req.emit('data', body);
    req.emit('end');
    await handled;

    expect(onBundle).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.payload).toMatchObject({
      success: true,
      data: { byteLength: expect.any(Number), bundle: { householdId: 'household-1' } },
    });
    expect(res.headers['X-Household-Bundle-Bytes']).toMatch(/^\d+$/);
    expect(events[0]).toMatchObject({ type: 'accepted', bytes: body.length, memberCount: 2 });
    expect(router.getMetrics()).toMatchObject({ accepted: 1, bytesRead: body.length });
  });

  it('rejects a declared length above the ceiling before reading the body', async () => {
    const req = request({ 'content-length': '9' });
    const res = responseDouble();
    const onBundle = jest.fn();
    const router = createHouseholdBundleRouter({ maxBytes: 8, onBundle });

    await router.handle(req, res);

    expect(res.status).toHaveBeenCalledWith(413);
    expect(errorCode(res)).toBe('PAYLOAD_TOO_LARGE');
    expect(res.headers['X-Household-Bundle-Limit']).toBe('8');
    expect(onBundle).not.toHaveBeenCalled();
    expect(router.getMetrics()).toMatchObject({ rejected: 1, bytesRead: 0 });
  });

  it('requires a single valid Content-Length and a POST method', async () => {
    const missing = responseDouble();
    await createHouseholdBundleRouter().handle(request({}), missing);
    expect(missing.status).toHaveBeenCalledWith(411);
    expect(errorCode(missing)).toBe('HOUSEHOLD_BUNDLE_LENGTH_REQUIRED');

    const duplicate = responseDouble();
    await createHouseholdBundleRouter().handle(
      request({ 'content-length': ['4', '4'] }),
      duplicate,
    );
    expect(duplicate.status).toHaveBeenCalledWith(411);

    const wrongMethod = responseDouble();
    await createHouseholdBundleRouter().handle(
      request({ 'content-length': '2' }, 'GET'),
      wrongMethod,
    );
    expect(wrongMethod.status).toHaveBeenCalledWith(405);
    expect(errorCode(wrongMethod)).toBe('HOUSEHOLD_BUNDLE_METHOD');
  });

  it('rejects bodies that exceed the stream ceiling or disagree with the header', async () => {
    const oversized = request({ 'content-length': '2' });
    const oversizedRes = responseDouble();
    const oversizedRouter = createHouseholdBundleRouter({ maxBytes: 4 });
    const oversizedHandled = oversizedRouter.handle(oversized, oversizedRes);
    oversized.emit('data', Buffer.from('0123456789'));
    await oversizedHandled;
    expect(oversizedRes.status).toHaveBeenCalledWith(413);
    expect(errorCode(oversizedRes)).toBe('PAYLOAD_TOO_LARGE');

    const body = Buffer.from('{"a":1}');
    const mismatched = request({ 'content-length': String(body.length - 1) });
    const mismatchedRes = responseDouble();
    const router = createHouseholdBundleRouter();
    const handled = router.handle(mismatched, mismatchedRes);
    mismatched.emit('data', body);
    mismatched.emit('end');
    await handled;
    expect(mismatchedRes.status).toHaveBeenCalledWith(400);
    expect(errorCode(mismatchedRes)).toBe('HOUSEHOLD_BUNDLE_LENGTH_MISMATCH');
  });

  it('rejects malformed JSON and invalid bundles with typed envelopes', async () => {
    const badJson = Buffer.from('{bad');
    const jsonReq = request({ 'content-length': String(badJson.length) });
    const jsonRes = responseDouble();
    const jsonHandled = createHouseholdBundleRouter().handle(jsonReq, jsonRes);
    jsonReq.emit('data', badJson);
    jsonReq.emit('end');
    await jsonHandled;
    expect(jsonRes.status).toHaveBeenCalledWith(400);
    expect(errorCode(jsonRes)).toBe('HOUSEHOLD_BUNDLE_INVALID_JSON');

    const invalidBody = Buffer.from(
      JSON.stringify({ householdId: 'h', ownerId: 'u', members: [] }),
    );
    const invalidReq = request({ 'content-length': String(invalidBody.length) });
    const invalidRes = responseDouble();
    const invalidRouter = createHouseholdBundleRouter();
    const invalidHandled = invalidRouter.handle(invalidReq, invalidRes);
    invalidReq.emit('data', invalidBody);
    invalidReq.emit('end');
    await invalidHandled;

    expect(invalidRes.status).toHaveBeenCalledWith(422);
    expect(errorCode(invalidRes)).toBe('HOUSEHOLD_BUNDLE_INVALID');
    const payload = invalidRes.payload as { error: { details: { codes: string } } };
    expect(payload.error.details.codes).toContain('MISSING_FIELD');
    expect(invalidRouter.getMetrics().byCode).toMatchObject({ HOUSEHOLD_BUNDLE_INVALID: 1 });
  });

  it('returns a safe 500 when the consumer fails', async () => {
    const body = Buffer.from(JSON.stringify(validBundle()));
    const req = request({ 'content-length': String(body.length) });
    const res = responseDouble();
    const router = createHouseholdBundleRouter({
      onBundle: async () => {
        throw new Error('database password leaked');
      },
    });

    const handled = router.handle(req, res);
    req.emit('data', body);
    req.emit('end');
    await handled;

    expect(res.status).toHaveBeenCalledWith(500);
    expect(errorCode(res)).toBe('HOUSEHOLD_BUNDLE_CONSUMER_FAILED');
    expect(JSON.stringify(res.payload)).not.toContain('database password leaked');
  });
});

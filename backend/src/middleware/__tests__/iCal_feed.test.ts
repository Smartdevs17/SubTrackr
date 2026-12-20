import {
  createICalFeedAbuseHandlers,
  DEFAULT_ABUSE_INTAKE_POLICY,
  InMemoryAbuseStore,
} from '../iCal_feed';

function makeReq(overrides: Record<string, unknown> = {}): any {
  return { params: {}, body: {}, headers: {}, ...overrides };
}

function makeRes(): any {
  const data: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
  return {
    _data: data,
    status(code: number) {
      data.status = code;
      return this;
    },
    json(body: unknown) {
      data.body = body;
      return this;
    },
    setHeader(k: string, v: string) {
      data.headers[k] = v;
    },
  };
}

describe('iCal feed abuse middleware', () => {
  it('submitAbuseReport returns 201 on success', async () => {
    const store = new InMemoryAbuseStore();
    const { submitAbuseReport } = createICalFeedAbuseHandlers({ store, now: () => 1_000 });

    const req = makeReq({
      params: { feedId: 'feed-1' },
      body: { id: 'r1', reporterId: 'user-a', category: 'spam' },
    });
    const res = makeRes();
    await submitAbuseReport(req, res);
    expect(res._data.status).toBe(201);
    expect((res._data.body as any).report.feedId).toBe('feed-1');
  });

  it('submitAbuseReport returns 400 on invalid input', async () => {
    const { submitAbuseReport } = createICalFeedAbuseHandlers({ now: () => 1_000 });
    const req = makeReq({ params: { feedId: 'feed-2' }, body: {} });
    const res = makeRes();
    await submitAbuseReport(req, res);
    expect(res._data.status).toBe(400);
  });

  it('submitAbuseReport returns 422 for invalid category', async () => {
    const { submitAbuseReport } = createICalFeedAbuseHandlers({ now: () => 1_000 });
    const req = makeReq({
      params: { feedId: 'feed-3' },
      body: { id: 'r2', reporterId: 'user-b', category: 'violence' },
    });
    const res = makeRes();
    await submitAbuseReport(req, res);
    expect(res._data.status).toBe(422);
  });

  it('submitAbuseReport returns 409 for duplicate', async () => {
    const store = new InMemoryAbuseStore();
    const { submitAbuseReport } = createICalFeedAbuseHandlers({ store, now: () => 1_000 });
    const body = { id: 'dup', reporterId: 'user-c', category: 'spam' };
    const req1 = makeReq({ params: { feedId: 'feed-4' }, body });
    const req2 = makeReq({ params: { feedId: 'feed-4' }, body });
    await submitAbuseReport(req1, makeRes());
    const res2 = makeRes();
    await submitAbuseReport(req2, res2);
    expect(res2._data.status).toBe(409);
  });

  it('reviewAbuseReport returns 200 on success', async () => {
    const store = new InMemoryAbuseStore();
    const handlers = createICalFeedAbuseHandlers({ store, now: () => 1_000 });
    // First submit a report
    await handlers.submitAbuseReport(
      makeReq({ params: { feedId: 'feed-5' }, body: { id: 'r3', reporterId: 'user-d', category: 'malware' } }),
      makeRes(),
    );

    const req = makeReq({ params: { feedId: 'feed-5', reportId: 'r3' }, body: { action: 'actioned' } });
    const res = makeRes();
    await handlers.reviewAbuseReport(req, res);
    expect(res._data.status).toBe(200);
    expect((res._data.body as any).report.status).toBe('actioned');
  });

  it('reviewAbuseReport returns 400 for invalid action', async () => {
    const { reviewAbuseReport } = createICalFeedAbuseHandlers({ now: () => 1_000 });
    const req = makeReq({ params: { reportId: 'r4' }, body: { action: 'delete' } });
    const res = makeRes();
    await reviewAbuseReport(req, res);
    expect(res._data.status).toBe(400);
  });

  it('feedBlockGuard blocks a blocked feed', () => {
    const store = new InMemoryAbuseStore();
    const { submitAbuseReport, feedBlockGuard } = createICalFeedAbuseHandlers({
      store,
      policy: { ...DEFAULT_ABUSE_INTAKE_POLICY, maxOpenReportsBeforeBlock: 1 },
      now: () => 1_000,
    });

    // Block the feed by submitting one report
    submitAbuseReport(
      makeReq({ params: { feedId: 'feed-6' }, body: { id: 'rx', reporterId: 'user-e', category: 'spam' } }),
      makeRes(),
    );

    const req = makeReq({ params: { feedId: 'feed-6' } });
    const res = makeRes();
    const next = jest.fn();
    feedBlockGuard(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res._data.status).toBe(403);
  });

  it('feedBlockGuard passes through for non-blocked feeds', () => {
    const { feedBlockGuard } = createICalFeedAbuseHandlers({ now: () => 1_000 });
    const req = makeReq({ params: { feedId: 'feed-7' } });
    const res = makeRes();
    const next = jest.fn();
    feedBlockGuard(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('tracks metrics', async () => {
    const store = new InMemoryAbuseStore();
    const handlers = createICalFeedAbuseHandlers({ store, now: () => 1_000 });
    await handlers.submitAbuseReport(
      makeReq({ params: { feedId: 'feed-8' }, body: { id: 'rz', reporterId: 'user-f', category: 'spam' } }),
      makeRes(),
    );
    expect(handlers.getMetrics().reported).toBe(1);
    handlers.resetMetrics();
    expect(handlers.getMetrics().reported).toBe(0);
  });
});

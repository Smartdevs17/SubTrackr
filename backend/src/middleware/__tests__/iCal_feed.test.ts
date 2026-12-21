import {
  createICalFeedAbuseHandlers,
  createCoalescedFeedWriter,
  createLazyICalFeedLoader,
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
    send(body: unknown) {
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

describe('lazy iCal feed loader (coalesced reads)', () => {
  it('renders on first miss then serves cache hits', async () => {
    let renders = 0;
    const loader = createLazyICalFeedLoader({
      now: () => 42,
      render: async (feedId) => {
        renders += 1;
        return { feedId, body: `VCALENDAR:${feedId}`, contentType: 'text/calendar', generatedAt: 42 };
      },
    });

    const a = await loader.get('feed-a');
    const b = await loader.get('feed-a');
    expect(a.body).toBe('VCALENDAR:feed-a');
    expect(b.body).toBe('VCALENDAR:feed-a');
    expect(renders).toBe(1);
    expect(loader.getMetrics()).toMatchObject({ hits: 1, misses: 1, coalescedLoads: 0 });
  });

  it('coalesces concurrent cache misses into a single render', async () => {
    let renders = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const loader = createLazyICalFeedLoader({
      render: async (feedId) => {
        renders += 1;
        await gate;
        return { feedId, body: 'ok', contentType: 'text/calendar', generatedAt: 1 };
      },
    });

    const p1 = loader.get('feed-x');
    const p2 = loader.get('feed-x');
    const p3 = loader.get('feed-x');
    release();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(renders).toBe(1);
    expect(r1.body).toBe('ok');
    expect(r2.body).toBe('ok');
    expect(r3.body).toBe('ok');
    expect(loader.getMetrics().coalescedLoads).toBe(2);
  });

  it('invalidates cache so next read re-renders', async () => {
    let renders = 0;
    const loader = createLazyICalFeedLoader({
      render: async (feedId) => ({ feedId, body: `v${++renders}`, contentType: 'text/calendar', generatedAt: renders }),
    });
    expect((await loader.get('f')).body).toBe('v1');
    loader.invalidate('f');
    expect((await loader.get('f')).body).toBe('v2');
    expect(loader.getMetrics().invalidations).toBe(1);
  });
});

describe('coalesced server writes', () => {
  it('coalesces burst mutations into a single persist', async () => {
    const persisted: Array<{ feedId: string; state: number }> = [];
    const writer = createCoalescedFeedWriter<number>({
      flushDelayMs: 0,
      persist: async (feedId, state) => { persisted.push({ feedId, state }); },
    });

    await Promise.all([writer.schedule('feed-1', 1), writer.schedule('feed-1', 2), writer.schedule('feed-1', 3)]);
    expect(persisted).toEqual([{ feedId: 'feed-1', state: 3 }]);
    expect(writer.getMetrics()).toMatchObject({ writes: 1, flushedBatches: 1, coalescedWrites: 2 });
  });

  it('flushAll flushes pending work', async () => {
    const persisted: number[] = [];
    const writer = createCoalescedFeedWriter<number>({
      flushDelayMs: 1000,
      persist: async (_id, state) => { persisted.push(state); },
    });
    const p = writer.schedule('f', 7);
    expect(writer.pendingCount()).toBe(1);
    await writer.flushAll();
    await p;
    expect(persisted).toEqual([7]);
  });
});

describe('iCal feed handlers with lazy load + coalesced writes', () => {
  it('serves cached feed and invalidates on mutation', async () => {
    let renders = 0;
    const loader = createLazyICalFeedLoader({
      render: async (feedId) => ({ feedId, body: `body-${++renders}`, contentType: 'text/calendar', generatedAt: renders }),
    });
    const persisted: string[] = [];
    const writer = createCoalescedFeedWriter<any>({
      flushDelayMs: 0,
      persist: async (feedId) => { persisted.push(feedId); },
    });
    const handlers = createICalFeedAbuseHandlers({ store: new InMemoryAbuseStore(), now: () => 1, feedLoader: loader, feedWriter: writer });

    const res1 = makeRes();
    await handlers.serveFeed(makeReq({ params: { feedId: 'feed-a' } }), res1);
    expect(res1._data.status).toBe(200);
    expect(res1._data.body).toBe('body-1');

    const res2 = makeRes();
    await handlers.serveFeed(makeReq({ params: { feedId: 'feed-a' } }), res2);
    expect(res2._data.body).toBe('body-1');
    expect(renders).toBe(1);

    await handlers.submitAbuseReport(
      makeReq({ params: { feedId: 'feed-a' }, body: { id: 'r1', reporterId: 'u1', category: 'spam' } }),
      makeRes(),
    );
    // mutation should have invalidated cache and scheduled coalesced write
    expect(loader.has('feed-a')).toBe(false);
    expect(persisted).toEqual(['feed-a']);

    const res3 = makeRes();
    await handlers.serveFeed(makeReq({ params: { feedId: 'feed-a' } }), res3);
    expect(res3._data.body).toBe('body-2');
    expect(renders).toBe(2);
  });
});

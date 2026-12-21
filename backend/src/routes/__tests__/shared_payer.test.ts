import { createSharedPayerRoute } from '../shared_payer';

function makeReq(params: any = {}, query: any = {}): any { return { params, query }; }
function makeRes(): any {
  const data: any = { headers: {} };
  return { _data: data, status(code: number) { data.status = code; return this; }, json(body: any) { data.body = body; return this; } };
}

describe('shared_payer route', () => {
  it('returns inline fallback without blocking on resolver', async () => {
    const handler = createSharedPayerRoute({ loadPayer: async () => null, now: () => new Date('2026-01-01T00:00:00Z') });
    const res = makeRes();
    await handler(makeReq({ householdId: 'hh-1' }, {}), res);
    expect(res._data.status).toBe(200);
    expect(res._data.body.status).toBe('fallback');
    expect(res._data.body.payer.householdId).toBe('hh-1');
  });

  it('hydrates when requested', async () => {
    const handler = createSharedPayerRoute({
      loadPayer: async (householdId) => ({ payerId: 'p1', householdId, displayName: 'Alex', shareRatio: 0.5, currency: 'USD', updatedAt: '2026-01-01T00:00:00Z' }),
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
    const res = makeRes();
    await handler(makeReq({ householdId: 'hh-2' }, { hydrate: 'true' }), res);
    expect(res._data.status).toBe(200);
    expect(res._data.body.status).toBe('resolved');
    expect(res._data.body.payer.payerId).toBe('p1');
  });

  it('rejects missing householdId', async () => {
    const handler = createSharedPayerRoute({ loadPayer: async () => null });
    const res = makeRes();
    await handler(makeReq({}, {}), res);
    expect(res._data.status).toBe(400);
  });
});

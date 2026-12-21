import { handleReceiptParse, receiptParser } from '../receipt_parser';

function makeRes() {
  const data: any = {};
  return { _data: data, status(code: number) { data.status = code; return this; }, json(body: any) { data.body = body; } };
}

describe('receipt_parser app handler', () => {
  beforeEach(() => {
    receiptParser.clear();
    receiptParser.resetMetrics();
  });

  it('returns 405 for non-POST', () => {
    const res = makeRes();
    handleReceiptParse({ method: 'GET' }, res as any);
    expect(res._data.status).toBe(405);
  });

  it('parses and returns metrics', () => {
    const res = makeRes();
    handleReceiptParse({ method: 'POST', body: { merchant: 'Cafe', currency: 'USD', totalMinor: 1200, lineItems: [] } }, res as any);
    expect(res._data.status).toBe(200);
    expect(res._data.body.receipt.merchant).toBe('Cafe');
    expect(res._data.body.metrics.parses).toBeGreaterThanOrEqual(1);
  });

  it('returns 400 on invalid receipt', () => {
    const res = makeRes();
    handleReceiptParse({ method: 'POST', body: { currency: 'USD' } }, res as any);
    expect(res._data.status).toBe(400);
    expect(res._data.body.error.code).toBe('INVALID_RECEIPT');
  });

  it('shares parser cache across calls', () => {
    const a = makeRes();
    const b = makeRes();
    const body = { merchant: 'Store', currency: 'USD', totalMinor: 100, lineItems: [] };
    handleReceiptParse({ method: 'POST', body }, a as any);
    handleReceiptParse({ method: 'POST', body }, b as any);
    expect(receiptParser.getMetrics().cacheHits).toBe(1);
  });
});

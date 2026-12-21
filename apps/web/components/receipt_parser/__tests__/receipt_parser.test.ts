import { createReceiptParser, parseReceipt } from '../index';

describe('receipt_parser (schema-aware cache)', () => {
  it('parses a valid v1 receipt', () => {
    const parsed = parseReceipt({
      schemaVersion: 'v1',
      merchant: 'Acme',
      currency: 'usd',
      total: '12.34',
      issuedAt: '2026-01-01',
      lineItems: [{ description: 'Plan', amountMinor: 1234, quantity: 1 }],
    });
    expect(parsed.merchant).toBe('Acme');
    expect(parsed.currency).toBe('USD');
    expect(parsed.totalMinor).toBe(1234);
    expect(parsed.lineItems).toHaveLength(1);
  });

  it('uses schema-aware key so formatting differences hit cache', () => {
    const parser = createReceiptParser();
    const a = parser.parse({ merchant: 'Acme', currency: 'USD', totalMinor: 500, lineItems: [{ description: 'X', amountMinor: 500, quantity: 1 }] });
    const b = parser.parse({ merchant: '  Acme  ', currency: 'usd', total: '5.00', lineItems: [{ description: 'X', amountMinor: 500, quantity: 1 }] });
    expect(a).toEqual(b);
    expect(parser.getMetrics()).toMatchObject({ parses: 2, cacheHits: 1, cacheMisses: 1, errors: 0 });
  });

  it('different schema-relevant fields produce miss', () => {
    const parser = createReceiptParser();
    parser.parse({ merchant: 'Acme', currency: 'USD', totalMinor: 500, lineItems: [] });
    parser.parse({ merchant: 'Acme', currency: 'USD', totalMinor: 700, lineItems: [] });
    expect(parser.getMetrics()).toMatchObject({ cacheHits: 0, cacheMisses: 2 });
  });

  it('evicts oldest entries when over capacity', () => {
    const parser = createReceiptParser({ maxCacheEntries: 2 });
    parser.parse({ merchant: 'A', totalMinor: 1, currency: 'USD', lineItems: [] });
    parser.parse({ merchant: 'B', totalMinor: 1, currency: 'USD', lineItems: [] });
    parser.parse({ merchant: 'C', totalMinor: 1, currency: 'USD', lineItems: [] });
    expect(parser.size()).toBe(2);
    expect(parser.getMetrics().evictions).toBe(1);
  });

  it('counts errors and throws on invalid input', () => {
    const parser = createReceiptParser();
    expect(() => parser.parse({ merchant: '', totalMinor: 1 } as any)).toThrow(/merchant/);
    expect(parser.getMetrics().errors).toBe(1);
  });
});

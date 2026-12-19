import { normalizeStatementRows, parseStatementCsv } from '../statement_scrape';

describe('statement scrape service', () => {
  it('normalizes valid rows', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const result = normalizeStatementRows(
      [
        { date: '2026-01-02', description: 'Netflix', amount: '-15.99', currency: 'usd' },
        { date: '2026-01-03T00:00:00Z', merchant: 'Spotify', amount: 9.99 },
      ],
      { source: 'bank_csv', logger, metrics },
    );

    expect(result.stats).toEqual({ total: 2, parsed: 2, failed: 0 });
    expect(result.transactions[0]).toMatchObject({
      description: 'Netflix',
      merchant: 'Netflix',
      amountCents: -1599,
      currency: 'USD',
    });
    expect(result.transactions[1].merchant).toBe('Spotify');
    expect(result.transactions[0].id).toMatch(/^stmt_[0-9a-f]{8}$/);
    expect(logger.info).toHaveBeenCalledWith('statement_scrape.completed', expect.objectContaining({ parsed: 2 }));
    expect(metrics.increment).toHaveBeenCalledWith('statement_scrape.rows_parsed_total', 2, { source: 'bank_csv' });
  });

  it('reports row-level failures without dropping valid rows', () => {
    const result = normalizeStatementRows([
      { date: 'bad-date', amount: '1.00', description: 'X' },
      { date: '2026-01-02', amount: 'oops', description: 'Y' },
      { date: '2026-01-03', amount: '2.50', description: 'Z' },
    ]);
    expect(result.stats).toEqual({ total: 3, parsed: 1, failed: 2 });
    expect(result.errors[0]).toMatchObject({ index: 0 });
    expect(result.errors[1].message).toContain('invalid amount');
    expect(result.transactions[0].description).toBe('Z');
  });

  it('parses CSV including quoted commas', () => {
    const csv = [
      'date,description,amount,currency',
      '2026-01-02,"ACME, Inc.",-12.34,USD',
      '2026-01-03,"Coffee ""Roasters""",5.00,USD',
    ].join('\n');
    const result = parseStatementCsv(csv, { source: 'csv' });
    expect(result.stats.failed).toBe(0);
    expect(result.transactions[0].description).toBe('ACME, Inc.');
    expect(result.transactions[1].description).toBe('Coffee "Roasters"');
  });

  it('rejects invalid top-level input', () => {
    expect(() => normalizeStatementRows(null as any)).toThrow('rows must be an array');
    expect(() => parseStatementCsv(123 as any)).toThrow('csv must be a string');
  });
});

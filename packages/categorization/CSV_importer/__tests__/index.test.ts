import { CsvImporterError, parseCsvWithCeilings } from '../index';

describe('CSV importer ceilings', () => {
  it('parses valid CSV within ceilings', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const csv = 'date,amount,merchant\n2026-01-01,12.00,Netflix\n2026-01-02,9.99,Spotify\n';
    const result = parseCsvWithCeilings(
      { content: csv, contentLengthBytes: Buffer.byteLength(csv, 'utf8'), source: 'test' },
      { logger, metrics, policy: { maxContentLengthBytes: 1024 } },
    );

    expect(result.headers).toEqual(['date', 'amount', 'merchant']);
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0].record.merchant).toBe('Netflix');
    expect(metrics.increment).toHaveBeenCalledWith('csv_import.accepted_total', 1, { source: 'test' });
  });

  it('rejects missing content length by default', () => {
    expect(() => parseCsvWithCeilings({ content: 'a,b\n1,2\n' })).toThrow(CsvImporterError);
    try {
      parseCsvWithCeilings({ content: 'a,b\n1,2\n' });
    } catch (error) {
      expect((error as CsvImporterError).code).toBe('CONTENT_LENGTH_REQUIRED');
    }
  });

  it('rejects declared or actual oversize payloads', () => {
    const csv = 'a,b\n1,2\n';
    expect(() =>
      parseCsvWithCeilings({ content: csv, contentLengthBytes: 999 }, { policy: { maxContentLengthBytes: 10 } }),
    ).toThrow(expect.objectContaining({ code: 'CONTENT_LENGTH_EXCEEDED' }));

    expect(() =>
      parseCsvWithCeilings({ content: csv, contentLengthBytes: 5 }, { policy: { maxContentLengthBytes: 5 } }),
    ).toThrow(expect.objectContaining({ code: 'CONTENT_LENGTH_EXCEEDED' }));
  });

  it('enforces row, column and cell ceilings', () => {
    expect(() =>
      parseCsvWithCeilings({ content: 'a,b\n1,2\n3,4\n', contentLengthBytes: 20 }, { policy: { maxRows: 1, requireContentLength: false } }),
    ).toThrow(expect.objectContaining({ code: 'ROW_LIMIT_EXCEEDED' }));

    expect(() =>
      parseCsvWithCeilings({ content: 'a,b,c\n1,2,3\n', contentLengthBytes: 20 }, { policy: { maxColumns: 2, requireContentLength: false } }),
    ).toThrow(expect.objectContaining({ code: 'COLUMN_LIMIT_EXCEEDED' }));

    expect(() =>
      parseCsvWithCeilings({ content: 'a\nabcdef\n', contentLengthBytes: 20 }, { policy: { maxCellBytes: 3, requireContentLength: false } }),
    ).toThrow(expect.objectContaining({ code: 'CELL_LIMIT_EXCEEDED' }));
  });
});

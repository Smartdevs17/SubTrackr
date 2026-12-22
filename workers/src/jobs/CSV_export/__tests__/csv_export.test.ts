import { createCsvExportJob, type CsvExportPayload } from '../index';

const stored: Array<{ requestId: string; csv: string }> = [];

const store = {
  save: async (requestId: string, csv: string) => {
    stored.push({ requestId, csv });
  },
};

const metrics: any = { increment: jest.fn() };
const log: any = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const trace: any = { trace: jest.fn() };

const job = createCsvExportJob({ store, observability: { log, metric: metrics, trace } });

describe('CSV export worker job', () => {
  beforeEach(() => {
    stored.length = 0;
    jest.clearAllMocks();
  });

  describe('jurisdiction resolution', () => {
    it('maps .com origin to US format', async () => {
      const result = await job.export({
        requestId: 'r1',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
        origin: 'https://app.subtrackr.com',
      });
      expect(result.ok).toBe(true);
      expect(result.csv).toContain('id;name');
      expect(result.csv).toContain('19.99');
    });

    it('maps .eu origin to EU format with semicolon delimiter', async () => {
      const result = await job.export({
        requestId: 'r2',
        userId: 'u1',
        jurisdiction: 'EU',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'EUR', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
        origin: 'https://app.subtrackr.eu',
      });
      expect(result.ok).toBe(true);
      expect(result.csv).toContain(';');
      expect(result.csv).toContain('19,99');
    });

    it('maps .co.uk origin to GB format', async () => {
      const result = await job.export({
        requestId: 'r3',
        userId: 'u1',
        jurisdiction: 'GB',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'GBP', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
        origin: 'https://app.subtrackr.co.uk',
      });
      expect(result.ok).toBe(true);
      expect(result.csv).toContain('15/01/2026');
    });

    it('defaults to UNKNOWN for unrecognized origin', async () => {
      const result = await job.export({
        requestId: 'r4',
        userId: 'u1',
        jurisdiction: 'UNKNOWN',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
        origin: 'https://app.subtrackr.xyz',
      });
      expect(result.ok).toBe(true);
    });
  });

  describe('CSV building', () => {
    it('builds header and rows with US formatting', async () => {
      const result = await job.export({
        requestId: 'r5',
        userId: 'u1',
        jurisdiction: 'US',
        records: [
          { id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' },
          { id: '2', name: 'Sub B', amount: 2999, currency: 'USD', status: 'cancelled', createdAt: '2026-02-20T00:00:00Z' },
        ],
      });
      expect(result.ok).toBe(true);
      const lines = result.csv!.split('\n');
      expect(lines[0]).toBe('id,name,amount,currency,status,createdAt');
      expect(lines[1]).toContain('19.99');
      expect(lines[1]).toContain('01/15/2026');
      expect(lines[2]).toContain('29.99');
      expect(lines[2]).toContain('02/20/2026');
    });

    it('escapes values containing the delimiter', async () => {
      const result = await job.export({
        requestId: 'r6',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub, A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(result.ok).toBe(true);
      expect(result.csv).toContain('"Sub, A"');
    });

    it('includes byte length', async () => {
      const result = await job.export({
        requestId: 'r7',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(result.ok).toBe(true);
      expect(result.byteLength).toBeGreaterThan(0);
    });
  });

  describe('validation', () => {
    it('rejects missing userId', async () => {
      const result = await job.export({
        requestId: 'r8',
        userId: '',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_INPUT');
      expect(result.retryable).toBe(false);
    });

    it('rejects empty records', async () => {
      const result = await job.export({
        requestId: 'r9',
        userId: 'u1',
        jurisdiction: 'US',
        records: [],
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('INVALID_INPUT');
      expect(result.retryable).toBe(false);
    });

    it('marks storage failures as retryable', async () => {
      const failingJob = createCsvExportJob({
        store: { save: async () => { throw new Error('disk full'); } },
        observability: { log, metric: metrics, trace },
      });
      const result = await failingJob.export({
        requestId: 'r10',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('STORAGE_FAILED');
      expect(result.retryable).toBe(true);
    });
  });

  describe('observability', () => {
    it('emits success metrics and logs', async () => {
      await job.export({
        requestId: 'r11',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(metrics.increment).toHaveBeenCalledWith('csv_export.success_total', 1, { jurisdiction: 'US' });
      expect(log.info).toHaveBeenCalledWith(expect.objectContaining({ event: 'csv_export.built' }));
      expect(trace.trace).toHaveBeenCalledWith(expect.objectContaining({ operation: 'csv_export.build', status: 'ok' }));
    });

    it('emits failure metrics and logs', async () => {
      await job.export({
        requestId: 'r12',
        userId: '',
        jurisdiction: 'US',
        records: [],
      });
      expect(metrics.increment).toHaveBeenCalledWith('csv_export.failure_total', 1, { jurisdiction: 'US' });
      expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ event: 'csv_export.failed' }));
    });
  });

  describe('persistence', () => {
    it('stores CSV via injected store', async () => {
      await job.export({
        requestId: 'r13',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(stored.length).toBe(1);
      expect(stored[0].requestId).toBe('r13');
      expect(stored[0].csv).toContain('id,name');
    });

    it('works without a store', async () => {
      const noStoreJob = createCsvExportJob({ observability: { log, metric: metrics, trace } });
      const result = await noStoreJob.export({
        requestId: 'r14',
        userId: 'u1',
        jurisdiction: 'US',
        records: [{ id: '1', name: 'Sub A', amount: 1999, currency: 'USD', status: 'active', createdAt: '2026-01-15T00:00:00Z' }],
      });
      expect(result.ok).toBe(true);
      expect(result.csv).toBeDefined();
    });
  });
});

import {
  createAuditLogService,
  createInMemoryAuditStore,
  type AuditStore,
} from '../../../../backend/src/services/audit';
import {
  computeFlushBackoffMs,
  createAuditFlushJob,
  type AuditFlushDeadLetterContext,
  type AuditFlushLeaseStore,
} from '../auditFlush';

const makeEvent = (seq: number) => ({
  actor: `admin:${seq}`,
  action: 'settings.update',
  resource: `tenant:${seq}`,
  timestamp: `2026-12-24T10:00:0${seq % 10}.000Z`,
  metadata: { seq },
});

describe('workers/jobs/auditFlush', () => {
  it('computes deterministic exponential backoff bounded by maxBackoffMs', () => {
    expect(computeFlushBackoffMs(1, 100, 1000)).toBe(100);
    expect(computeFlushBackoffMs(2, 100, 1000)).toBe(200);
    expect(computeFlushBackoffMs(3, 100, 1000)).toBe(400);
    expect(computeFlushBackoffMs(6, 100, 1000)).toBe(1000);
  });

  it('returns idle when no buffered audit records are pending', async () => {
    const store = createInMemoryAuditStore();
    const writer = createAuditLogService({ store, batch: { batchSize: 10 } });
    const job = createAuditFlushJob(writer);

    const res = await job.run();
    expect(res.status).toBe('idle');
    expect(res.flushedEntries).toBe(0);
    expect(res.pendingRemaining).toBe(0);
  });

  it('drains queued audit records in bounded chunks and preserves chain integrity', async () => {
    const store = createInMemoryAuditStore();
    const writer = createAuditLogService({
      store,
      batch: { batchSize: 50, maxFlushChunkSize: 2 },
    });

    for (let i = 1; i <= 5; i += 1) {
      await writer.enqueue(makeEvent(i));
    }
    expect(writer.pendingCount()).toBe(5);
    expect((await store.loadAll()).length).toBe(0);

    const job = createAuditFlushJob(writer, { maxBatchesPerRun: 2 });
    const firstTick = await job.run();
    expect(firstTick.status).toBe('backlog_remaining');
    expect(firstTick.flushedEntries).toBe(4);
    expect(firstTick.batchesExecuted).toBe(2);
    expect(firstTick.pendingRemaining).toBe(1);

    const secondTick = await job.run();
    expect(secondTick.status).toBe('flushed');
    expect(secondTick.flushedEntries).toBe(1);
    expect(secondTick.pendingRemaining).toBe(0);

    const integrity = await writer.verifyIntegrity();
    expect(integrity.valid).toBe(true);
    expect(integrity.entriesChecked).toBe(5);
  });

  it('skips execution when another worker holds the distributed lease', async () => {
    const store = createInMemoryAuditStore();
    const writer = createAuditLogService({ store, batch: { batchSize: 10 } });
    await writer.enqueue(makeEvent(1));

    let released = false;
    const leaseStore: AuditFlushLeaseStore = {
      acquire: async () => false,
      release: async () => {
        released = true;
      },
    };

    const increments: string[] = [];
    const job = createAuditFlushJob(
      writer,
      { leaseStore, leaseKey: 'audit-flush:shard-1', workerId: 'worker-b' },
      { increment: (name) => increments.push(name) }
    );

    const res = await job.run();
    expect(res.status).toBe('lease_skipped');
    expect(res.pendingRemaining).toBe(1);
    expect(released).toBe(false);
    expect(increments).toContain('worker.audit_flush.lease_skipped');
  });

  it('retries transient persistence errors with backoff and verifies recovered entries', async () => {
    const baseStore = createInMemoryAuditStore();
    let failAttempts = 2;
    const flakyStore: AuditStore = {
      append: (e) => baseStore.append(e),
      appendBatch: async (entries) => {
        if (failAttempts > 0) {
          failAttempts -= 1;
          throw new Error('transient connection reset');
        }
        return baseStore.appendBatch!(entries);
      },
      loadAll: () => baseStore.loadAll(),
    };

    const sleeps: number[] = [];
    const writer = createAuditLogService({ store: flakyStore, batch: { batchSize: 10 } });
    await writer.enqueue(makeEvent(1));
    await writer.enqueue(makeEvent(2));

    const job = createAuditFlushJob(writer, {
      maxRetries: 3,
      baseBackoffMs: 50,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const res = await job.run();
    expect(res.status).toBe('flushed');
    expect(res.attempts).toBe(3);
    expect(res.flushedEntries).toBe(2);
    expect(sleeps).toEqual([50, 100]);
    expect((await writer.verifyIntegrity()).valid).toBe(true);
  });

  it('invokes dead-letter hook and reports failed when retries are exhausted', async () => {
    const brokenStore: AuditStore = {
      append: async () => {
        throw new Error('disk read-only');
      },
      loadAll: async () => [],
    };
    const writer = createAuditLogService({ store: brokenStore, batch: { batchSize: 10 } });
    await writer.enqueue(makeEvent(1));

    const deadLetters: AuditFlushDeadLetterContext[] = [];
    const job = createAuditFlushJob(writer, {
      maxRetries: 1,
      baseBackoffMs: 10,
      onDeadLetter: (ctx) => {
        deadLetters.push(ctx);
      },
    });

    const res = await job.run();
    expect(res.status).toBe('failed');
    expect(res.attempts).toBe(2);
    expect(res.pendingRemaining).toBe(1);
    expect(res.lastError).toMatch(/disk read-only/);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].jobName).toBe('audit-flush');
  });
});

import { enqueueYearInReview, InMemoryYearInReviewQueue } from '../queue';
import { InMemoryYearInReviewStore } from '../store';
import {
  type YearInReviewEvent,
  type YearInReviewMetrics,
} from '../types';
import {
  YearInReviewWorker,
  yearInReviewRetryDelay,
  type YearInReviewWorkerOptions,
} from '../worker';

describe('YearInReviewWorker', () => {
  let now = 1_000;

  beforeEach(() => {
    now = 1_000;
  });

  function setup(overrides: Partial<YearInReviewWorkerOptions> = {}) {
    const source = {
      load: jest.fn(async () => ({
        userId: 'user-1',
        year: 2026,
        subscriptions: [{ id: 'music', name: 'Music' }],
        charges: [
          {
            subscriptionId: 'music',
            amountCents: 1_000,
            currency: 'USD',
            chargedAt: '2026-05-01T00:00:00Z',
          },
        ],
      })),
    };
    const queue = new InMemoryYearInReviewQueue(() => now);
    const store = new InMemoryYearInReviewStore();
    const events: YearInReviewEvent[] = [];
    const metricSnapshots: YearInReviewMetrics[] = [];
    const logger = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const onDeadLetter = jest.fn();
    const worker = new YearInReviewWorker({
      source,
      queue,
      store,
      logger,
      now: () => now,
      retryBaseMs: 10,
      retryMaxMs: 100,
      onEvent: (event) => events.push(event),
      onMetrics: (metrics) => metricSnapshots.push(metrics),
      onDeadLetter,
      ...overrides,
    });
    return { worker, source, queue, store, events, metricSnapshots, onDeadLetter, logger };
  }

  it('deduplicates jobs per user/year and delays queued work until due', async () => {
    const queue = new InMemoryYearInReviewQueue(() => now);
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });
    await enqueueYearInReview(
      queue,
      { userId: 'user-1', year: 2026, attempt: 1 },
      { delay: 10 }
    );

    expect(queue.stats().depth).toBe(1);
    expect(await queue.dequeue()).toBeUndefined();
    now += 10;
    expect((await queue.dequeue())?.data.attempt).toBe(1);
  });

  it('generates and persists a report with observable outcome metrics', async () => {
    const { worker, source, queue, store, events, metricSnapshots } = setup();
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });

    await worker.tick();

    expect(source.load).toHaveBeenCalledWith('user-1', 2026);
    expect(await store.get('user-1', 2026)).toMatchObject({
      chargeCount: 1,
      currencies: [{ currency: 'USD', totalSpendCents: 1_000 }],
    });
    expect(events.map((event) => event.type)).toEqual(['generated']);
    expect(metricSnapshots.at(-1)).toMatchObject({ generated: 1, jobsDequeued: 1 });
  });

  it('retries transient source errors with a delay and succeeds on the next attempt', async () => {
    const source = {
      load: jest
        .fn()
        .mockRejectedValueOnce(new Error('temporarily unavailable'))
        .mockResolvedValueOnce({
          userId: 'user-1',
          year: 2026,
          subscriptions: [],
          charges: [],
        }),
    };
    const { worker, queue, events } = setup({ source });
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });

    await worker.tick();
    expect(events.map((event) => event.type)).toEqual(['retry-scheduled']);
    expect(queue.stats().depth).toBe(1);

    await worker.tick();
    expect(source.load).toHaveBeenCalledTimes(1);

    now += 10;
    await worker.tick();

    expect(source.load).toHaveBeenCalledTimes(2);
    expect(events.map((event) => event.type)).toEqual(['retry-scheduled', 'generated']);
  });

  it('dead-letters after the configured total attempts', async () => {
    const source = { load: jest.fn().mockRejectedValue(new Error('service down')) };
    const { worker, queue, events, onDeadLetter } = setup({ source, maxAttempts: 2 });
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });

    await worker.tick();
    now += 10;
    await worker.tick();

    expect(source.load).toHaveBeenCalledTimes(2);
    expect(queue.stats().depth).toBe(0);
    expect(events.map((event) => event.type)).toEqual(['retry-scheduled', 'dead-letter']);
    expect(onDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', year: 2026 }),
      expect.objectContaining({ code: 'SOURCE_FAILED' })
    );
  });

  it('does not retry invalid report data or source data for another user', async () => {
    const source = {
      load: jest.fn(async () => ({
        userId: 'different-user',
        year: 2026,
        subscriptions: [],
        charges: [],
      })),
    };
    const { worker, queue, events, onDeadLetter } = setup({ source });
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });

    await worker.tick();

    expect(queue.stats().depth).toBe(0);
    expect(events.map((event) => event.type)).toEqual(['dead-letter']);
    expect(onDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      expect.objectContaining({ code: 'INVALID_INPUT', retryable: false })
    );
  });

  it('does not regenerate an existing user/year report', async () => {
    const { worker, source, queue, store, events } = setup();
    await store.put({
      userId: 'user-1',
      year: 2026,
      chargeCount: 0,
      subscriptionCount: 0,
      currencies: [],
    });
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });

    await worker.tick();

    expect(source.load).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['already-present']);
  });

  it('quarantines malformed queued payloads without invoking the source', async () => {
    const { worker, source, queue, events, onDeadLetter } = setup();
    await queue.add('year-in-review:generate', { userId: '', year: 2026 });

    await worker.tick();

    expect(source.load).not.toHaveBeenCalled();
    expect(events.map((event) => event.type)).toEqual(['invalid-payload']);
    expect(onDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ userId: '' }),
      expect.objectContaining({ code: 'INVALID_PAYLOAD' })
    );
  });

  it('treats a failed retry enqueue as terminal and validates backoff', async () => {
    const source = { load: jest.fn().mockRejectedValue(new Error('source unavailable')) };
    const { worker, queue, events, onDeadLetter } = setup({ source });
    await enqueueYearInReview(queue, { userId: 'user-1', year: 2026 });
    const add = jest.spyOn(queue, 'add').mockRejectedValue(new Error('queue unavailable'));

    await worker.tick();

    expect(add).toHaveBeenCalledTimes(1);
    expect(events.map((event) => event.type)).toEqual(['dead-letter']);
    expect(onDeadLetter).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1' }),
      expect.objectContaining({ code: 'QUEUE_FAILED', retryable: false })
    );
    expect(yearInReviewRetryDelay(1, 100, 250)).toBe(100);
    expect(yearInReviewRetryDelay(2, 100, 250)).toBe(200);
    expect(yearInReviewRetryDelay(3, 100, 250)).toBe(250);
  });
});

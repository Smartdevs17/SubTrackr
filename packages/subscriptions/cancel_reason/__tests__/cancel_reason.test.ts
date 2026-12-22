import {
  CANCEL_REASON_DEBOUNCE_METRICS as M,
  CANCEL_REASON_UPDATED_EVENT,
  CancelReasonDebounceError,
  cancelReasonKey,
  createCancelReasonDebouncer,
  type CancelReasonDebouncerOptions,
  type CancelReasonUpdatedEvent,
  type DebounceScheduler,
} from '../index';

/** Deterministic scheduler + clock: timers fire only when `advance` is called. */
function createManualTime() {
  let now = Date.parse('2026-12-01T00:00:00.000Z');
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const scheduler: DebounceScheduler = {
    setTimeout: (fn, ms) => {
      const id = ++nextId;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  return {
    scheduler,
    clock: () => now,
    timerCount: () => timers.size,
    advance(ms: number): void {
      const target = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | undefined;
        for (const entry of timers) {
          if (entry[1].at <= target && (!due || entry[1].at < due[1].at)) due = entry;
        }
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
  };
}

function setup(overrides: Partial<CancelReasonDebouncerOptions> = {}) {
  const time = createManualTime();
  const published: CancelReasonUpdatedEvent[] = [];
  const publish = jest.fn((event: CancelReasonUpdatedEvent) => {
    published.push(event);
  });
  const metrics = { increment: jest.fn(), gauge: jest.fn() };
  const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const tracer = { onFlush: jest.fn() };
  const debouncer = createCancelReasonDebouncer({
    publish,
    waitMs: 300,
    maxWaitMs: 1_000,
    retryDelayMs: 500,
    scheduler: time.scheduler,
    clock: time.clock,
    metrics,
    logger,
    tracer,
    ...overrides,
  });
  return { time, published, publish, metrics, logger, tracer, debouncer };
}

const metricCount = (metrics: { increment: jest.Mock }, name: string): number =>
  metrics.increment.mock.calls.filter((call) => call[0] === name).length;

const base = { subscriptionId: 'sub_1', userId: 'usr_1' };

describe('createCancelReasonDebouncer', () => {
  it('collapses a burst of edits into one trailing emission with the last value', () => {
    const { time, published, debouncer, metrics, tracer } = setup();
    const reasons = ['too_expensive', 'not_using', 'missing_features', 'other'];
    reasons.forEach((reason, i) => {
      debouncer.submit({ ...base, sequence: i + 1, reason });
      time.advance(100);
    });
    expect(published).toHaveLength(0);

    time.advance(199);
    expect(published).toHaveLength(0);
    time.advance(1);
    expect(published).toHaveLength(1);

    const [event] = published;
    expect(event.type).toBe(CANCEL_REASON_UPDATED_EVENT);
    expect(event.aggregateId).toBe('sub_1');
    expect(event.id).toBe('cancel_reason:sub_1:usr_1:4');
    expect(event.payload).toMatchObject({
      subscriptionId: 'sub_1',
      userId: 'usr_1',
      sequence: 4,
      reason: { reason: 'other' },
      coalescedCount: 4,
      cause: 'quiet',
      attempt: 1,
    });
    expect(metricCount(metrics, M.RECEIVED)).toBe(4);
    expect(metricCount(metrics, M.COALESCED)).toBe(3);
    expect(metricCount(metrics, M.EMITTED)).toBe(1);
    expect(metrics.gauge).toHaveBeenLastCalledWith(M.PENDING_KEYS, 0);
    expect(tracer.onFlush).toHaveBeenCalledWith(expect.objectContaining({ status: 'ok', cause: 'quiet' }));
    expect(debouncer.stats()).toMatchObject({ received: 4, coalesced: 3, emitted: 1, pendingKeys: 0 });
  });

  it('forces a flush at maxWaitMs while edits keep arriving', () => {
    const { time, published, debouncer } = setup();
    for (let i = 0; i < 6; i += 1) {
      debouncer.submit({ ...base, sequence: i + 1, reason: 'not_using' });
      time.advance(200);
    }
    expect(published).toHaveLength(1);
    expect(published[0].payload).toMatchObject({ sequence: 5, coalescedCount: 5, cause: 'max_wait' });
    expect(published[0].occurredAt).toBe(new Date(time.clock() - 200).toISOString());
    expect(debouncer.pendingCount()).toBe(1);
  });

  it('debounces independent keys independently', () => {
    const { time, published, debouncer } = setup();
    debouncer.submit({ ...base, sequence: 1, reason: 'too_expensive' });
    time.advance(200);
    debouncer.submit({ subscriptionId: 'sub_2', userId: 'usr_1', sequence: 1, reason: 'not_using' });
    debouncer.submit({ subscriptionId: 'sub_1', userId: 'usr_2', sequence: 1, reason: 'other' });
    expect(debouncer.pendingCount()).toBe(3);

    time.advance(100);
    expect(published.map((e) => e.payload.subscriptionId)).toEqual(['sub_1']);
    time.advance(200);
    expect(published).toHaveLength(3);
    expect(new Set(published.map((e) => cancelReasonKey(e.payload.subscriptionId, e.payload.userId))).size).toBe(3);
  });

  it('flushes immediately on a terminal update and on flush()', async () => {
    const { time, published, debouncer } = setup();
    debouncer.submit({ ...base, sequence: 1, reason: 'too_expensive' });
    const result = debouncer.submit({ ...base, sequence: 2, reason: 'not_using', terminal: true });
    expect(result.status).toBe('flushing');
    expect(published).toHaveLength(1);
    expect(published[0].payload).toMatchObject({ cause: 'terminal', sequence: 2, coalescedCount: 2 });
    expect(time.timerCount()).toBe(0);

    debouncer.submit({ subscriptionId: 'sub_9', userId: 'usr_a', sequence: 1, reason: 'other' });
    debouncer.submit({ subscriptionId: 'sub_9', userId: 'usr_b', sequence: 1, reason: 'other' });
    await expect(debouncer.flush('sub_9')).resolves.toBe(2);
    expect(published).toHaveLength(3);
    expect(debouncer.pendingCount()).toBe(0);
    await expect(debouncer.flush('sub_missing', 'usr_x')).resolves.toBe(0);
  });

  it('drops stale and duplicate sequences, including late arrivals after a flush', () => {
    const { time, published, debouncer, metrics, logger } = setup();
    debouncer.submit({ ...base, sequence: 5, reason: 'missing_features' });
    expect(debouncer.submit({ ...base, sequence: 3, reason: 'other' }).status).toBe('stale');
    expect(debouncer.submit({ ...base, sequence: 5, reason: 'other' }).status).toBe('stale');
    time.advance(300);
    expect(published[0].payload.reason.reason).toBe('missing_features');

    expect(debouncer.submit({ ...base, sequence: 4, reason: 'other' }).status).toBe('stale');
    expect(debouncer.pendingCount()).toBe(0);
    expect(metricCount(metrics, M.DROPPED_STALE)).toBe(3);
    expect(logger.warn).toHaveBeenCalledWith('cancel_reason.stale_update_dropped', expect.any(Object));
  });

  it('validates and normalises reasons with typed errors', () => {
    const { time, published, debouncer, metrics } = setup();
    const codeOf = (fn: () => unknown): string | undefined => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(CancelReasonDebounceError);
        return (error as CancelReasonDebounceError).code;
      }
      return undefined;
    };

    expect(codeOf(() => debouncer.submit({ ...base, sequence: 1, reason: 'bogus' }))).toBe('INVALID_REASON');
    expect(
      codeOf(() =>
        debouncer.submit({ ...base, sequence: 1, reason: { reason: 'other', comment: 'x'.repeat(281) } })
      )
    ).toBe('INVALID_REASON');
    expect(codeOf(() => debouncer.submit({ ...base, subscriptionId: ' ', sequence: 1, reason: 'other' }))).toBe(
      'INVALID_UPDATE'
    );
    expect(codeOf(() => debouncer.submit({ ...base, sequence: -1, reason: 'other' }))).toBe('INVALID_UPDATE');
    expect(codeOf(() => debouncer.submit({ ...base, sequence: 1.5, reason: 'other' }))).toBe('INVALID_UPDATE');
    expect(metricCount(metrics, M.REJECTED)).toBe(5);

    debouncer.submit({ ...base, sequence: 1, reason: { reason: 'other', comment: '  switching  ' } });
    debouncer.submit({ ...base, sequence: 2, reason: '  too_expensive ' });
    time.advance(300);
    expect(published[0].payload.reason).toEqual({ reason: 'too_expensive' });
  });

  it('keeps the latest value and retries after a publish failure', async () => {
    const { time, published, debouncer, publish, metrics, logger, tracer } = setup();
    publish.mockImplementationOnce(() => Promise.reject(new Error('stream unavailable')));

    debouncer.submit({ ...base, sequence: 1, reason: 'too_expensive' });
    time.advance(300);
    await debouncer.whenIdle();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(metricCount(metrics, M.PUBLISH_FAILURES)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      'cancel_reason.publish_failed',
      expect.objectContaining({ message: 'stream unavailable' })
    );
    expect(tracer.onFlush).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
    expect(debouncer.pendingCount()).toBe(1);

    time.advance(500);
    await debouncer.whenIdle();
    expect(published).toHaveLength(1);
    expect(published[0].payload).toMatchObject({ cause: 'retry', attempt: 2, sequence: 1 });
    expect(published[0].id).toBe(publish.mock.calls[0][0].id);
  });

  it('drops after maxRetries and lets a newer value supersede a failed one', async () => {
    let rejectFirst: (error: Error) => void = () => {};
    const { time, published, debouncer, publish, metrics } = setup({ maxRetries: 1 });

    publish
      .mockImplementationOnce(() => new Promise<void>((_, reject) => (rejectFirst = reject)))
      .mockImplementation((event: CancelReasonUpdatedEvent) => {
        published.push(event);
      });
    debouncer.submit({ ...base, sequence: 1, reason: 'too_expensive' });
    time.advance(300); // seq 1 in flight
    debouncer.submit({ ...base, sequence: 2, reason: 'not_using' }); // newer value pending
    rejectFirst(new Error('timeout'));
    await debouncer.whenIdle();
    time.advance(300);
    expect(published.map((e) => e.payload.sequence)).toEqual([2]);

    publish.mockImplementation(() => {
      throw new Error('down');
    });
    debouncer.submit({ subscriptionId: 'sub_2', userId: 'usr_1', sequence: 1, reason: 'other' });
    time.advance(300);
    await debouncer.whenIdle();
    time.advance(500);
    await debouncer.whenIdle();
    expect(debouncer.pendingCount()).toBe(0);
    expect(metricCount(metrics, M.DROPPED_EXHAUSTED)).toBe(1);
  });

  it('bounds pending keys by flushing the oldest key first', () => {
    const { published, debouncer, logger } = setup({ maxPendingKeys: 2 });
    ['sub_a', 'sub_b', 'sub_c'].forEach((subscriptionId) =>
      debouncer.submit({ subscriptionId, userId: 'usr_1', sequence: 1, reason: 'other' })
    );
    expect(published).toHaveLength(1);
    expect(published[0].payload).toMatchObject({ subscriptionId: 'sub_a', cause: 'backpressure' });
    expect(debouncer.pendingCount()).toBe(2);
    expect(logger.warn).toHaveBeenCalledWith('cancel_reason.backpressure_flush', expect.any(Object));
  });

  it('flushAll and dispose flush pending keys, cancel timers and reject later submits', async () => {
    const { time, published, debouncer } = setup();
    debouncer.submit({ ...base, sequence: 1, reason: 'other' });
    await expect(debouncer.flushAll()).resolves.toBe(1);
    expect(published[0].payload.cause).toBe('flush_all');

    debouncer.submit({ ...base, sequence: 2, reason: 'other' });
    debouncer.submit({ subscriptionId: 'sub_2', userId: 'usr_1', sequence: 1, reason: 'not_using' });
    await expect(debouncer.dispose()).resolves.toBe(2);
    expect(published.slice(1).map((e) => e.payload.cause)).toEqual(['dispose', 'dispose']);
    expect(time.timerCount()).toBe(0);
    expect(() => debouncer.submit({ ...base, sequence: 3, reason: 'other' })).toThrow(
      expect.objectContaining({ code: 'DISPOSED' })
    );
  });

  it('rejects invalid configuration', () => {
    const code = (options: Partial<CancelReasonDebouncerOptions>): string | undefined => {
      try {
        createCancelReasonDebouncer(options as CancelReasonDebouncerOptions);
      } catch (error) {
        return (error as CancelReasonDebounceError).code;
      }
      return undefined;
    };
    const publish = jest.fn();
    expect(code({})).toBe('INVALID_CONFIG');
    expect(code({ publish, waitMs: 0 })).toBe('INVALID_CONFIG');
    expect(code({ publish, waitMs: 500, maxWaitMs: 100 })).toBe('INVALID_CONFIG');
    expect(code({ publish, maxPendingKeys: 0 })).toBe('INVALID_CONFIG');
    expect(code({ publish, maxRetries: -1 })).toBe('INVALID_CONFIG');
    expect(code({ publish })).toBeUndefined();
  });

  it('works with the default system scheduler under jest fake timers', () => {
    jest.useFakeTimers();
    try {
      const publish = jest.fn();
      const debouncer = createCancelReasonDebouncer({ publish, waitMs: 50, maxWaitMs: 200 });
      debouncer.submit({ ...base, sequence: 1, reason: 'other' });
      debouncer.submit({ ...base, sequence: 2, reason: 'not_using' });
      jest.advanceTimersByTime(49);
      expect(publish).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0][0].payload.reason.reason).toBe('not_using');
    } finally {
      jest.useRealTimers();
    }
  });
});

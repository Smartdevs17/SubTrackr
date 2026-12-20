import {
  createRenewalNoticeDebouncer,
  DEFAULT_RENEWAL_NOTICE_CONFIG,
  noticeWriteKey,
  noopRenewalNoticeMetrics,
  planRenewalNoticeFlush,
  RenewalNoticeError,
  validateRenewalNoticeConfig,
  validateRenewalNoticeInput,
  type RenewalNoticeMetrics,
  type RenewalNoticeWrite,
} from '../index';

const BASE = { kind: 'upcoming' as const, scheduledFor: '2026-12-20T00:00:00.000Z', payloadRevision: 'r1' };

function input(subscriptionId: string, revision: string | number = 'r1') {
  return { ...BASE, subscriptionId, payloadRevision: revision };
}

function fakeWriter() {
  const calls: RenewalNoticeWrite[][] = [];
  let failureMode: 'none' | 'always' = 'none';
  return {
    calls,
    failAlways(value: boolean) {
      failureMode = value ? 'always' : 'none';
    },
    write(writes: readonly RenewalNoticeWrite[]) {
      calls.push([...writes]);
      if (failureMode === 'always') return Promise.reject(new Error('db unavailable'));
      return Promise.resolve({ written: writes.length });
    },
  };
}

describe('renewal notice debounce and coalescing', () => {
  it('validates intents with typed errors', () => {
    const expectations: ReadonlyArray<[unknown, string]> = [
      [null, 'INVALID_INPUT'],
      [{ ...input('sub-1'), subscriptionId: '' }, 'INVALID_SUBSCRIPTION'],
      [{ ...input('sub-1'), subscriptionId: 'x'.repeat(129) }, 'INVALID_SUBSCRIPTION'],
      [{ ...input('sub-1'), kind: 'churn' }, 'INVALID_KIND'],
      [{ ...input('sub-1'), scheduledFor: 'soon' }, 'INVALID_SCHEDULED_FOR'],
      [{ ...input('sub-1'), payloadRevision: '' }, 'INVALID_REVISION'],
      [{ ...input('sub-1'), payloadRevision: Number.NaN }, 'INVALID_REVISION'],
      [{ ...input('sub-1'), userId: '' }, 'INVALID_INPUT'],    ];
    for (const [payload, code] of expectations) {
      expect(() => validateRenewalNoticeInput(payload as never)).toThrow(RenewalNoticeError);
      try {
        validateRenewalNoticeInput(payload as never);
      } catch (error) {
        expect((error as RenewalNoticeError).code).toBe(code);
      }
    }
    expect(validateRenewalNoticeInput(input('sub-1')).payloadRevision).toBe('r1');
    expect(validateRenewalNoticeInput({ ...input('sub-1'), payloadRevision: 7 }).payloadRevision).toBe('7');
  });

  it('buckets write keys per subscription, kind and renewal day', () => {
    expect(noticeWriteKey(input('sub-1'))).toBe('renewal-notice:sub-1:upcoming:2026-12-20');
    expect(noticeWriteKey({ ...input('sub-1'), kind: 'price_change' })).not.toBe(
      noticeWriteKey(input('sub-1'))
    );
    expect(noticeWriteKey({ ...input('sub-1'), scheduledFor: '2026-12-21T12:00:00.000Z' })).not.toBe(
      noticeWriteKey(input('sub-1'))
    );
    expect(noticeWriteKey({ ...input('sub-2') })).not.toBe(noticeWriteKey(input('sub-1')));
  });

  it('rejects invalid configuration', () => {
    expect(validateRenewalNoticeConfig()).toEqual(DEFAULT_RENEWAL_NOTICE_CONFIG);
    expect(() => validateRenewalNoticeConfig({ windowMs: -1 })).toThrow('windowMs');
    expect(() => validateRenewalNoticeConfig({ maxBatchSize: 0 })).toThrow('maxBatchSize');
    expect(() => createRenewalNoticeDebouncer({ writer: undefined as never })).toThrow(
      RenewalNoticeError
    );
  });

  it('coalesces duplicate intents and debounces the write window', async () => {
    const writer = fakeWriter();
    let clock = 1_000;
    const debouncer = createRenewalNoticeDebouncer({
      writer,
      config: { windowMs: 60_000 },
      now: () => clock,
    });

    const first = debouncer.enqueue(input('sub-1'));
    expect(first).toEqual({ queued: true, coalesced: false, pending: 1 });
    const duplicate = debouncer.enqueue(input('sub-1'));
    expect(duplicate).toEqual({ queued: false, coalesced: true, pending: 1 });

    const early = await debouncer.flush(clock + 59_999);
    expect(early).toEqual({ written: 0, batches: 0, deferred: 1, failed: 0 });
    expect(writer.calls).toHaveLength(0);

    const due = await debouncer.flush(clock + 60_000);
    expect(due).toEqual({ written: 1, batches: 1, deferred: 0, failed: 0 });
    expect(writer.calls).toHaveLength(1);
    expect(writer.calls[0]).toHaveLength(1);
    expect(writer.calls[0][0].key).toBe('renewal-notice:sub-1:upcoming:2026-12-20');
    expect(writer.calls[0][0].coalescedCount).toBe(2);
    expect(debouncer.pendingCount()).toBe(0);
  });

  it('supersedes the pending revision and restarts the window', async () => {
    const writer = fakeWriter();
    let clock = 1_000;
    const debouncer = createRenewalNoticeDebouncer({ writer, now: () => clock });
    debouncer.enqueue(input('sub-1', 'r1'), clock);
    clock += 30_000;
    const superseded = debouncer.enqueue(input('sub-1', 'r2'), clock);
    expect(superseded).toEqual({ queued: true, coalesced: false, pending: 1 });

    const tooEarly = await debouncer.flush(clock + 30_000);
    expect(tooEarly.written).toBe(0);
    const flushed = await debouncer.flush(clock + 60_001);
    expect(flushed.written).toBe(1);
    expect(writer.calls[0][0].payloadRevision).toBe('r2');
    expect(writer.calls[0][0].coalescedCount).toBe(2);
  });

  it('keeps entries pending when the writer fails', async () => {
    const writer = fakeWriter();
    writer.failAlways(true);
    const events: string[] = [];
    const metrics: Partial<RenewalNoticeMetrics> = {
      recordWriteFailed: (key) => events.push(`failed:${key}`),
    };
    let clock = 0;
    const debouncer = createRenewalNoticeDebouncer({ writer, metrics, now: () => clock });
    debouncer.enqueue(input('sub-1'));
    const failed = await debouncer.flush(clock + 10_000_000);
    expect(failed).toEqual({ written: 0, batches: 1, deferred: 0, failed: 1 });
    expect(debouncer.pendingCount()).toBe(1);
    expect(events[0]).toContain('renewal-notice:sub-1');

    writer.failAlways(false);
    const retried = await debouncer.flush(clock + 20_000_000);
    expect(retried.written).toBe(1);
    expect(debouncer.pendingCount()).toBe(0);
  });

  it('batches due writes and never exceeds the batch size', async () => {
    const writer = fakeWriter();
    const debouncer = createRenewalNoticeDebouncer({
      writer,
      config: { windowMs: 0, maxBatchSize: 3 },
    });
    for (let index = 0; index < 10; index += 1) {
      debouncer.enqueue(input(`sub-${index}`), 0);
    }
    const flushed = await debouncer.flush(1);
    expect(flushed).toEqual({ written: 10, batches: 4, deferred: 0, failed: 0 });
    expect(writer.calls.map((batch) => batch.length)).toEqual([3, 3, 3, 1]);
    const keys = writer.calls.flat().map((write) => write.key).sort();
    expect(new Set(keys).size).toBe(10);
  });

  it('plans flushes purely and deterministically', () => {
    const pending: RenewalNoticeWrite[] = [
      { key: 'b', subscriptionId: 's2', kind: 'upcoming', scheduledFor: BASE.scheduledFor, payloadRevision: 'r', dueAt: 50, enqueuedAt: 0, coalescedCount: 1 },
      { key: 'a', subscriptionId: 's1', kind: 'upcoming', scheduledFor: BASE.scheduledFor, payloadRevision: 'r', dueAt: 10, enqueuedAt: 0, coalescedCount: 1 },
      { key: 'c', subscriptionId: 's3', kind: 'upcoming', scheduledFor: BASE.scheduledFor, payloadRevision: 'r', dueAt: 5_000, enqueuedAt: 0, coalescedCount: 1 },
    ];
    const plan = planRenewalNoticeFlush(pending, 100, { windowMs: 0, maxBatchSize: 2 });
    expect(plan.due.map((write) => write.key)).toEqual(['a', 'b']);
    expect(plan.deferred.map((write) => write.key)).toEqual(['c']);
    expect(plan.batches).toHaveLength(1);
    expect(planRenewalNoticeFlush(pending, 100, { windowMs: 0, maxBatchSize: 2 })).toEqual(plan);
  });

  it('collapses a burst of repeated intents into one write per key', async () => {
    const writer = fakeWriter();
    const debouncer = createRenewalNoticeDebouncer({
      writer,
      config: { windowMs: 1_000, maxBatchSize: 64 },
    });
    const subscriptions = 200;
    const intents = 1_000;
    for (let index = 0; index < intents; index += 1) {
      const subscription = `sub-${index % subscriptions}`;
      const kind = index % 2 === 0 ? 'upcoming' : 'price_change';
      debouncer.enqueue(
        {
          subscriptionId: subscription,
          kind,
          scheduledFor: BASE.scheduledFor,
          payloadRevision: `rev-${Math.floor(index / (intents / subscriptions))}`,
        },
        0
      );
    }
    expect(debouncer.pendingCount()).toBeLessThanOrEqual(subscriptions * 2);
    const flushed = await debouncer.flush(10_000);
    expect(debouncer.pendingCount()).toBe(0);
    expect(writer.calls.flat()).toHaveLength(flushed.written);
    const emittedKeys = writer.calls.flat().map((write) => write.key);
    expect(new Set(emittedKeys).size).toBe(emittedKeys.length);
    const coalescedTotal = writer.calls
      .flat()
      .reduce((total, write) => total + write.coalescedCount, 0);
    expect(coalescedTotal).toBe(intents);
  });

  it('uses noop observability defaults without throwing', async () => {
    const writer = fakeWriter();
    const debouncer = createRenewalNoticeDebouncer({
      writer,
      metrics: noopRenewalNoticeMetrics,
    });
    debouncer.enqueue(input('sub-1'));
    await expect(debouncer.flush(Number.MAX_SAFE_INTEGER)).resolves.toMatchObject({ written: 1 });
  });
});

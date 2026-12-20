import {
  measureRetryPayloadSavings,
  PaymentRetryQueueFullError,
  PaymentRetryWriteCoalescer,
  type CompactPaymentRetryWrite,
  type PaymentRetryRecord,
  type PaymentRetryWriteIntent,
} from '../index';

function makeIntent(overrides: Partial<PaymentRetryWriteIntent> = {}): PaymentRetryWriteIntent {
  return {
    subscriptionId: 'sub-1',
    invoiceId: 'inv-1',
    idempotencyKey: 'idem-1',
    attempt: 1,
    reason: 'network timeout',
    status: 'scheduled',
    amountCents: 1499,
    currency: 'usd',
    nextRetryAtMs: 1_700_000_030_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('PaymentRetryWriteCoalescer', () => {
  it('shrinks wire payloads and coalesces rapid writes for the same invoice', async () => {
    const sentBatches: CompactPaymentRetryWrite[][] = [];
    const spans: Array<{ name: string; endAttrs?: Record<string, unknown> }> = [];
    const logs: string[] = [];

    const savings = measureRetryPayloadSavings(makeIntent());
    expect(savings.compactBytes).toBeLessThan(savings.rawBytes);
    expect(savings.bytesSaved).toBeGreaterThan(0);

    const coalescer = new PaymentRetryWriteCoalescer({
      flushIntervalMs: 0,
      transport: async (batch) => {
        sentBatches.push(batch);
      },
      logger: {
        info: (msg) => logs.push(msg),
        warn: (msg) => logs.push(msg),
        error: (msg) => logs.push(msg),
      },
      tracer: {
        startSpan: (name) => {
          const entry = { name, endAttrs: undefined as Record<string, unknown> | undefined };
          spans.push(entry);
          return {
            end: (attrs) => {
              entry.endAttrs = attrs;
            },
          };
        },
      },
    });

    expect(coalescer.enqueue(makeIntent({ attempt: 1 })).coalesced).toBe(false);
    expect(
      coalescer.enqueue(makeIntent({ attempt: 2, status: 'succeeded', nextRetryAtMs: null }))
        .coalesced,
    ).toBe(true);

    const flushed = await coalescer.flush();
    expect(flushed).toBe(1);
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0][0]).toMatchObject({
      s: 'sub-1',
      i: 'inv-1',
      k: 'idem-1',
      a: 2,
      r: 'transient_network',
      st: 'succeeded',
    });

    const stats = coalescer.getStats();
    expect(stats.enqueued).toBe(2);
    expect(stats.coalesced).toBe(1);
    expect(stats.writesSaved).toBe(1);
    expect(stats.flushed).toBe(1);
    expect(stats.bytesSaved).toBeGreaterThan(0);
    expect(spans[0]?.endAttrs?.status).toBe('ok');
    expect(logs).toContain('payment_retry.mobile.flushed');

    coalescer.dispose();
  });

  it('triggers automatic flush when maxBatchSize is reached', async () => {
    const sentBatches: CompactPaymentRetryWrite[][] = [];
    const coalescer = new PaymentRetryWriteCoalescer({
      maxBatchSize: 2,
      flushIntervalMs: 0,
      transport: async (batch) => {
        sentBatches.push(batch);
      },
    });

    coalescer.enqueue(makeIntent({ subscriptionId: 'sub-1', invoiceId: 'inv-1' }));
    coalescer.enqueue(makeIntent({ subscriptionId: 'sub-2', invoiceId: 'inv-2' }));

    await coalescer.drain();
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0]).toHaveLength(2);
    coalescer.dispose();
  });

  it('requeues failed writes without clobbering newer concurrent updates and drops after maxFlushRetries', async () => {
    let shouldFail = true;
    const dropped: PaymentRetryRecord[] = [];
    const coalescer = new PaymentRetryWriteCoalescer({
      flushIntervalMs: 0,
      maxFlushRetries: 1,
      onDrop: (record) => dropped.push(record),
      transport: async () => {
        if (shouldFail) {
          throw new Error('503 upstream');
        }
      },
    });

    coalescer.enqueue(makeIntent({ attempt: 1 }));
    await expect(coalescer.flush()).rejects.toThrow('503 upstream');
    expect(coalescer.getStats().pendingCount).toBe(1);

    // Concurrent newer update arrives before retry flush
    coalescer.enqueue(makeIntent({ attempt: 2, status: 'succeeded' }));
    await expect(coalescer.flush()).rejects.toThrow('503 upstream');

    // Second failure exceeds maxFlushRetries=1 -> dropped
    expect(dropped).toHaveLength(1);
    expect(dropped[0].attempt).toBe(2);
    expect(dropped[0].status).toBe('succeeded');
    expect(coalescer.getStats().droppedWrites).toBe(1);
    expect(coalescer.getStats().pendingCount).toBe(0);

    shouldFail = false;
    coalescer.dispose();
  });

  it('enforces bounded queue capacity with PaymentRetryQueueFullError', () => {
    const coalescer = new PaymentRetryWriteCoalescer({
      maxBatchSize: 2,
      maxPendingWrites: 2,
      flushIntervalMs: 0,
      transport: async () => new Promise(() => undefined),
    });

    coalescer.enqueue(makeIntent({ subscriptionId: 'sub-1', invoiceId: 'inv-1' }));
    // Keep one item pending while maxBatchSize=2 triggered an in-flight flush
    coalescer.enqueue(makeIntent({ subscriptionId: 'sub-2', invoiceId: 'inv-2' }));
    coalescer.enqueue(makeIntent({ subscriptionId: 'sub-3', invoiceId: 'inv-3' }));
    coalescer.enqueue(makeIntent({ subscriptionId: 'sub-4', invoiceId: 'inv-4' }));

    expect(() =>
      coalescer.enqueue(makeIntent({ subscriptionId: 'sub-5', invoiceId: 'inv-5' })),
    ).toThrow(PaymentRetryQueueFullError);
    expect(coalescer.getStats().rejectedWrites).toBe(1);
    coalescer.dispose();
  });
});

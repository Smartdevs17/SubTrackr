import {
  coalesceRetryWrites,
  decodeCompactRetryWrite,
  encodeCompactRetryWrite,
  PaymentRetryWriteValidationError,
  persistCoalescedPaymentRetries,
  retryCoalesceKey,
  type PaymentRetryRecord,
  type PaymentRetryWriteIntent,
  type PrismaPaymentRetryClient,
} from '../payment_retry';

function createInMemoryPrisma(initial: PaymentRetryRecord[] = []): {
  client: PrismaPaymentRetryClient;
  rows: Map<string, PaymentRetryRecord>;
  upsertCalls: number;
  transactionCalls: number;
  failOnChunk?: number;
} {
  const rows = new Map<string, PaymentRetryRecord>();
  for (const row of initial) {
    rows.set(retryCoalesceKey(row.subscriptionId, row.invoiceId), { ...row });
  }

  const state = {
    rows,
    upsertCalls: 0,
    transactionCalls: 0,
    failOnChunk: undefined as number | undefined,
    client: null as unknown as PrismaPaymentRetryClient,
  };

  const makeTx = (workingRows: Map<string, PaymentRetryRecord>): PrismaPaymentRetryClient => ({
    paymentRetry: {
      findUnique: async ({ where }) => {
        const key = retryCoalesceKey(
          where.subscriptionId_invoiceId.subscriptionId,
          where.subscriptionId_invoiceId.invoiceId,
        );
        const found = workingRows.get(key);
        return found ? { ...found } : null;
      },
      upsert: async ({ where, create, update }) => {
        state.upsertCalls += 1;
        const key = retryCoalesceKey(
          where.subscriptionId_invoiceId.subscriptionId,
          where.subscriptionId_invoiceId.invoiceId,
        );
        const existing = workingRows.get(key);
        const next: PaymentRetryRecord = existing ? { ...existing, ...update } : { ...create };
        workingRows.set(key, next);
        return { ...next };
      },
    },
    $transaction: async (fn) => fn(makeTx(workingRows)),
  });

  state.client = {
    paymentRetry: makeTx(rows).paymentRetry,
    $transaction: async (fn) => {
      state.transactionCalls += 1;
      if (state.failOnChunk && state.transactionCalls === state.failOnChunk) {
        throw new Error('simulated transaction failure');
      }
      const snapshot = new Map<string, PaymentRetryRecord>();
      for (const [k, v] of rows.entries()) {
        snapshot.set(k, { ...v });
      }
      const result = await fn(makeTx(snapshot));
      rows.clear();
      for (const [k, v] of snapshot.entries()) {
        rows.set(k, v);
      }
      return result;
    },
  };

  return state;
}

const BASE_INTENT: PaymentRetryWriteIntent = {
  subscriptionId: 'sub-1',
  invoiceId: 'inv-1',
  idempotencyKey: 'idem-1',
  attempt: 1,
  reason: 'ECONNRESET timeout',
  status: 'scheduled',
  amountCents: 1999,
  currency: 'usd',
  nextRetryAtMs: 1_700_000_060_000,
  updatedAtMs: 1_700_000_000_000,
};

describe('compact payment retry codec and coalescing', () => {
  it('encodes compact wire format and decodes back with normalized fields', () => {
    const compact = encodeCompactRetryWrite(BASE_INTENT);
    expect(compact).toEqual({
      s: 'sub-1',
      i: 'inv-1',
      k: 'idem-1',
      a: 1,
      r: 'transient_network',
      st: 'scheduled',
      ts: 1_700_000_000_000,
      amt: 1999,
      cur: 'USD',
      nxt: 1_700_000_060_000,
    });

    const decoded = decodeCompactRetryWrite(compact);
    expect(decoded.reason).toBe('transient_network');
    expect(decoded.currency).toBe('USD');
  });

  it('rejects malformed write intents with PaymentRetryWriteValidationError', () => {
    expect(() =>
      decodeCompactRetryWrite({ ...BASE_INTENT, subscriptionId: '  ' }),
    ).toThrow(PaymentRetryWriteValidationError);
    expect(() =>
      decodeCompactRetryWrite({ ...BASE_INTENT, attempt: 0 }),
    ).toThrow(PaymentRetryWriteValidationError);
    expect(() =>
      decodeCompactRetryWrite({ ...BASE_INTENT, status: 'bogus' as never }),
    ).toThrow(PaymentRetryWriteValidationError);
  });

  it('coalesces multiple writes for the same key and preserves idempotencyKey', () => {
    const coalesced = coalesceRetryWrites([
      BASE_INTENT,
      {
        ...BASE_INTENT,
        idempotencyKey: 'idem-rotated',
        attempt: 2,
        reason: '503 unavailable',
        status: 'scheduled',
        updatedAtMs: 1_700_000_010_000,
      },
      {
        ...BASE_INTENT,
        attempt: 2,
        status: 'succeeded',
        nextRetryAtMs: null,
        updatedAtMs: 1_700_000_020_000,
      },
    ]);

    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]).toMatchObject({
      subscriptionId: 'sub-1',
      invoiceId: 'inv-1',
      idempotencyKey: 'idem-1',
      attempt: 2,
      status: 'succeeded',
      amountCents: 1999,
      currency: 'USD',
    });
  });
});

describe('persistCoalescedPaymentRetries', () => {
  it('persists coalesced batches in bounded chunks and skips stale writes', async () => {
    const db = createInMemoryPrisma([
      {
        subscriptionId: 'sub-stale',
        invoiceId: 'inv-stale',
        idempotencyKey: 'idem-stale',
        attempt: 3,
        reason: 'card_declined',
        status: 'terminal',
        amountCents: 500,
        currency: 'USD',
        nextRetryAtMs: null,
        updatedAtMs: 1_700_000_050_000,
      },
    ]);

    const logs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const metrics: Array<{ name: string; value?: number }> = [];

    const result = await persistCoalescedPaymentRetries(
      db.client,
      [
        encodeCompactRetryWrite(BASE_INTENT),
        encodeCompactRetryWrite({ ...BASE_INTENT, attempt: 2, updatedAtMs: 1_700_000_005_000 }),
        encodeCompactRetryWrite({
          ...BASE_INTENT,
          subscriptionId: 'sub-2',
          invoiceId: 'inv-2',
          idempotencyKey: 'idem-2',
        }),
        encodeCompactRetryWrite({
          ...BASE_INTENT,
          subscriptionId: 'sub-stale',
          invoiceId: 'inv-stale',
          idempotencyKey: 'idem-stale',
          attempt: 2,
          status: 'scheduled',
          updatedAtMs: 1_700_000_060_000,
        }),
      ],
      {
        chunkSize: 2,
        logger: {
          info: (msg, meta) => logs.push({ msg, meta }),
          warn: () => undefined,
          error: () => undefined,
        },
        metrics: {
          increment: (name, value) => metrics.push({ name, value }),
          histogram: (name, value) => metrics.push({ name, value }),
        },
      },
    );

    expect(result).toMatchObject({
      received: 4,
      coalesced: 3,
      persisted: 2,
      skippedStale: 1,
      chunks: 2,
    });
    expect(db.upsertCalls).toBe(2);
    expect(db.transactionCalls).toBe(2);
    expect(db.rows.get(retryCoalesceKey('sub-stale', 'inv-stale'))?.status).toBe('terminal');
    expect(logs.some((l) => l.msg === 'payment_retry.prisma.batch_persisted')).toBe(true);
    expect(metrics.some((m) => m.name === 'payment_retry.prisma.coalesced_saved' && m.value === 1)).toBe(
      true,
    );
  });

  it('logs and rethrows when a transaction fails', async () => {
    const db = createInMemoryPrisma();
    db.failOnChunk = 1;
    const errors: string[] = [];

    await expect(
      persistCoalescedPaymentRetries(db.client, [BASE_INTENT], {
        logger: {
          info: () => undefined,
          warn: () => undefined,
          error: (msg) => errors.push(msg),
        },
      }),
    ).rejects.toThrow('simulated transaction failure');

    expect(errors).toEqual(['payment_retry.prisma.batch_failed']);
  });
});

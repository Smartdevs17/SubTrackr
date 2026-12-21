import {
  PaymentRetryError,
  PAYMENT_RETRY_SCHEMA_VERSION,
  type PaymentRetryPersistence,
  type PaymentRetryRecord,
} from '../../../prisma/payment_retry';
import {
  createPaymentRetryHandler,
  PaymentRetryDispatcher,
  type PaymentRetryRequestBody,
} from '../payment_retry';

const body: PaymentRetryRequestBody = {
  paymentId: 'pay-1',
  userId: 'user-1',
  failureClass: 'network',
  idempotencyKey: 'idem-1',
  occurredAt: '2026-12-01T00:00:00.000Z',
};

function persistence(initial?: PaymentRetryRecord): PaymentRetryPersistence & {
  saved: PaymentRetryRecord[];
} {
  let current = initial;
  const saved: PaymentRetryRecord[] = [];
  return {
    saved,
    async load() {
      return current;
    },
    async findByIdempotencyKey(key) {
      return current?.idempotencyKey === key ? current : undefined;
    },
    async save(record) {
      current = record;
      saved.push(record);
      return record;
    },
  };
}

describe('payment retry route', () => {
  it('dispatches a transient failure to a scheduled retry', async () => {
    const store = persistence();
    const observability = { log: jest.fn(), metric: jest.fn(), trace: jest.fn() };
    const response = await new PaymentRetryDispatcher({
      persistence: store,
      observability,
      now: () => new Date('2026-12-01T00:00:00.000Z'),
    }).dispatch(body);
    expect(response.httpStatus).toBe(200);
    expect(response.body.ok).toBe(true);
    if (response.body.ok) {
      expect(response.body.outcome.strategy).toBe('exponential-backoff');
      expect(response.body.record.status).toBe('scheduled');
      expect(response.body.record.attempt).toBe(1);
      expect(response.body.record.nextAttemptAt).toBeDefined();
    }
    expect(store.saved).toHaveLength(1);
    expect(observability.metric).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'payment_retry.scheduled' }),
    );
    expect(observability.trace).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'payment_retry.dispatch', status: 'ok' }),
    );
  });

  it('rejects an invalid request body', async () => {
    const response = await new PaymentRetryDispatcher({ persistence: persistence() }).dispatch(
      {} as PaymentRetryRequestBody,
    );
    expect(response.httpStatus).toBe(400);
    expect(response.body.ok).toBe(false);
    if (!response.body.ok) expect(response.body.error.code).toBe('INVALID_ATTEMPT');
  });

  it('does not retry suppressed failure classes', async () => {
    const store = persistence();
    const response = await new PaymentRetryDispatcher({ persistence: store }).dispatch({
      ...body,
      failureClass: 'fraud',
    });
    expect(response.body.ok).toBe(true);
    if (response.body.ok) {
      expect(response.body.outcome.decision).toBe('ignore');
      expect(response.body.record.status).toBe('terminal');
    }
  });

  it('refuses a terminal record', async () => {
    const terminal: PaymentRetryRecord = {
      id: 'retry-1',
      paymentId: 'pay-1',
      userId: 'user-1',
      idempotencyKey: 'idem-1',
      failureClass: 'network',
      status: 'terminal',
      attempt: 6,
      maxAttempts: 6,
      updatedAt: '2026-12-01T00:00:00.000Z',
      schemaVersion: PAYMENT_RETRY_SCHEMA_VERSION,
    };
    const response = await new PaymentRetryDispatcher({
      persistence: persistence(terminal),
    }).dispatch(body);
    expect(response.httpStatus).toBe(409);
    if (!response.body.ok) expect(response.body.error.code).toBe('INVALID_RECORD');
  });

  it('guards idempotency key reuse for another payment', async () => {
    const other: PaymentRetryRecord = {
      id: 'retry-2',
      paymentId: 'pay-2',
      userId: 'user-1',
      idempotencyKey: 'idem-1',
      failureClass: 'network',
      status: 'scheduled',
      attempt: 1,
      maxAttempts: 6,
      updatedAt: '2026-12-01T00:00:00.000Z',
      schemaVersion: PAYMENT_RETRY_SCHEMA_VERSION,
    };
    const response = await new PaymentRetryDispatcher({
      persistence: persistence(other),
    }).dispatch(body);
    if (!response.body.ok) expect(response.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('returns a retryable error when persistence fails', async () => {
    const failing: PaymentRetryPersistence = {
      load: async () => undefined,
      findByIdempotencyKey: async () => undefined,
      save: async () => {
        throw new Error('db unavailable');
      },
    };
    const response = await new PaymentRetryDispatcher({ persistence: failing }).dispatch(body);
    if (!response.body.ok) {
      expect(response.body.error.code).toBe('PERSIST_FAILED');
      expect(response.body.error.retryable).toBe(true);
    }
  });

  it('exposes an Express-compatible handler', async () => {
    const status = jest.fn(() => ({ json: jest.fn() }));
    await createPaymentRetryHandler({ persistence: persistence() })(
      { body },
      { status },
    );
    expect(status).toHaveBeenCalledWith(200);
  });

  it('keeps the typed error class available to callers', () => {
    expect(new PaymentRetryError('x', 'NO_STRATEGY').code).toBe('NO_STRATEGY');
  });
});

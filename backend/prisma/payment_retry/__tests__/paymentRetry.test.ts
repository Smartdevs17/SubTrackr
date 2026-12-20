import {
  backoffStrategy,
  dunningStrategy,
  dispatchRetryStrategy,
  immediateStrategy,
  mergePaymentRetryRecords,
  PaymentRetryError,
  PAYMENT_RETRY_SCHEMA_VERSION,
  stepUpStrategy,
  suppressionStrategy,
  validatePaymentRetryAttempt,
  type PaymentRetryAttempt,
  type PaymentRetryRecord,
} from '../index';

const attempt = (
  failureClass: PaymentRetryAttempt['failureClass'],
  errorCode?: string,
): PaymentRetryAttempt => ({
  paymentId: 'pay-1',
  userId: 'user-1',
  failureClass,
  errorCode,
  idempotencyKey: 'idem-1',
  occurredAt: '2026-12-01T00:00:00.000Z',
});

const record = (overrides: Partial<PaymentRetryRecord> = {}): PaymentRetryRecord => ({
  id: 'retry-1',
  paymentId: 'pay-1',
  userId: 'user-1',
  idempotencyKey: 'idem-1',
  failureClass: 'network',
  status: 'scheduled',
  attempt: 0,
  maxAttempts: 6,
  updatedAt: '2026-12-01T00:00:00.000Z',
  schemaVersion: PAYMENT_RETRY_SCHEMA_VERSION,
  ...overrides,
});

describe('payment retry strategy catalogue', () => {
  it('dispatches failure classes to the right strategy', () => {
    expect(dispatchRetryStrategy(attempt('network'))).toBe(backoffStrategy);
    expect(dispatchRetryStrategy(attempt('authentication_required'))).toBe(stepUpStrategy);
    expect(dispatchRetryStrategy(attempt('card_declined'))).toBe(dunningStrategy);
    expect(dispatchRetryStrategy(attempt('fraud'))).toBe(suppressionStrategy);
    expect(dispatchRetryStrategy(attempt('unsupported' as PaymentRetryAttempt['failureClass']))).toBe(
      immediateStrategy,
    );
  });

  it('gives bounded exponential backoff with deterministic jitter', () => {
    expect(backoffStrategy.backoff(1)).toBeGreaterThanOrEqual(60_000);
    expect(backoffStrategy.backoff(1)).toBeLessThan(61_000);
    expect(backoffStrategy.backoff(20)).toBeLessThanOrEqual(3_600_000 + 1000);
  });

  it('terminalises hard declines and expired cards', () => {
    expect(dunningStrategy.decide(record(), attempt('expired_card')).decision).toBe('terminal');
    expect(
      dunningStrategy.decide(record(), attempt('card_declined', 'do_not_honor')).decision,
    ).toBe('terminal');
    expect(dunningStrategy.decide(record(), attempt('card_declined')).decision).toBe('retry');
  });

  it('terminalises suppressed and unknown failures without retrying', () => {
    expect(suppressionStrategy.decide(undefined, attempt('fraud')).decision).toBe('ignore');
    expect(immediateStrategy.decide(undefined, attempt('invalid_request')).decision).toBe(
      'terminal',
    );
  });

  it('stops after exhausting the attempt budget', () => {
    expect(
      backoffStrategy.decide(record({ attempt: 6 }), attempt('network')).decision,
    ).toBe('terminal');
  });

  it('requires the authentication step-up within two attempts', () => {
    expect(stepUpStrategy.decide(undefined, attempt('authentication_required')).decision).toBe(
      'retry',
    );
    expect(
      stepUpStrategy.decide(record({ attempt: 2 }), attempt('authentication_required'))
        .decision,
    ).toBe('terminal');
  });

  it('validates attempts', () => {
    expect(() => validatePaymentRetryAttempt(attempt('network'))).not.toThrow();
    expect(() =>
      validatePaymentRetryAttempt({ ...attempt('network'), occurredAt: 'bad' }),
    ).toThrow(PaymentRetryError);
  });

  it('merges records monotonically and guards idempotency', () => {
    const current = record({ attempt: 3, status: 'succeeded' });
    const merged = mergePaymentRetryRecords(current, record({ attempt: 1, status: 'retrying' }));
    expect(merged.attempt).toBe(3);
    expect(merged.status).toBe('succeeded');
    expect(() =>
      mergePaymentRetryRecords(current, record({ idempotencyKey: 'other' })),
    ).toThrow(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    expect(() =>
      mergePaymentRetryRecords(current, {
        ...record({ attempt: 4 }),
        schemaVersion: 99 as PaymentRetryRecord['schemaVersion'],
      }),
    ).toThrow(PaymentRetryError);
  });
});

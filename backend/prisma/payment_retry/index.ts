/**
 * Payment-retry strategy catalogue.
 *
 * The Prisma layer owns durable retry records and a deterministic dispatch
 * table keyed by failure class. Strategies decide *when* and *how* to retry;
 * they never talk to the datastore directly.
 */

export const PAYMENT_RETRY_SCHEMA_VERSION = 1 as const;

export type PaymentRetrySchemaVersion = typeof PAYMENT_RETRY_SCHEMA_VERSION;

export type PaymentRetryFailureClass =
  | 'card_declined'
  | 'insufficient_funds'
  | 'expired_card'
  | 'authentication_required'
  | 'rate_limited'
  | 'network'
  | 'provider_unavailable'
  | 'fraud'
  | 'invalid_request';

export type PaymentRetryStatus =
  | 'pending'
  | 'scheduled'
  | 'retrying'
  | 'succeeded'
  | 'terminal';

export interface PaymentRetryRecord {
  readonly id: string;
  readonly paymentId: string;
  readonly userId: string;
  readonly idempotencyKey: string;
  readonly failureClass: PaymentRetryFailureClass;
  readonly status: PaymentRetryStatus;
  readonly attempt: number;
  readonly maxAttempts: number;
  /** ISO timestamp of the last attempt. */
  readonly lastAttemptAt?: string;
  /** ISO timestamp of the next permitted attempt. */
  readonly nextAttemptAt?: string;
  readonly lastError?: string;
  readonly updatedAt: string;
  readonly schemaVersion: PaymentRetrySchemaVersion;
}

export interface PaymentRetryOutcome {
  readonly decision: 'retry' | 'terminal' | 'ignore';
  readonly failureClass: PaymentRetryFailureClass;
  readonly strategy: string;
  readonly reason: string;
  readonly delayMs: number;
  readonly attempt: number;
  readonly maxAttempts: number;
}

export interface PaymentRetryAttempt {
  readonly paymentId: string;
  readonly userId: string;
  readonly failureClass: PaymentRetryFailureClass;
  readonly errorCode?: string;
  readonly occurredAt: string;
  readonly idempotencyKey: string;
}

export interface RetryStrategy {
  /** Stable strategy name used in telemetry and on the outcome. */
  readonly name: string;
  /** Failure classes handled by this strategy. */
  readonly supports: readonly PaymentRetryFailureClass[];
  /** Milliseconds to wait before attempt N (1-based). */
  backoff(attempt: number): number;
  /** Decide the outcome for an attempt against the current record. */
  decide(
    record: PaymentRetryRecord | undefined,
    attempt: PaymentRetryAttempt,
  ): PaymentRetryOutcome;
}

export interface PaymentRetryObservability {
  log?(entry: PaymentRetryLogEntry): void;
  metric?(entry: PaymentRetryMetric): void;
  trace?(entry: PaymentRetryTrace): void;
}

export interface PaymentRetryLogEntry {
  readonly level: 'info' | 'warn' | 'error';
  readonly event:
    | 'payment_retry.dispatch'
    | 'payment_retry.scheduled'
    | 'payment_retry.terminal'
    | 'payment_retry.persist.failed';
  readonly paymentId: string;
  readonly details?: Record<string, unknown>;
}

export interface PaymentRetryMetric {
  readonly name:
    | 'payment_retry.attempts'
    | 'payment_retry.scheduled'
    | 'payment_retry.terminal'
    | 'payment_retry.dispatch.duration_ms';
  readonly value: number;
  readonly tags: Readonly<Record<string, string>>;
}

export interface PaymentRetryTrace {
  readonly operation: 'payment_retry.dispatch' | 'payment_retry.persist';
  readonly paymentId: string;
  readonly durationMs: number;
  readonly status: 'ok' | 'error';
}

export class PaymentRetryError extends Error {
  readonly code:
    | 'INVALID_ATTEMPT'
    | 'NO_STRATEGY'
    | 'INVALID_RECORD'
    | 'IDEMPOTENCY_CONFLICT'
    | 'PERSIST_FAILED'
    | 'UNSUPPORTED_SCHEMA';
  readonly retryable: boolean;

  constructor(
    message: string,
    code: PaymentRetryError['code'],
    retryable: boolean = false,
  ) {
    super(message);
    this.name = 'PaymentRetryError';
    this.code = code;
    this.retryable = retryable;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function exponential(attempt: number, baseMs: number, capMs: number): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

function jitter(attempt: number, spreadMs: number): number {
  // Deterministic jitter keeps retries reproducible and testable.
  return ((attempt * 37) % 101) / 100 * spreadMs;
}

export const immediateStrategy: RetryStrategy = {
  name: 'immediate',
  supports: [],
  backoff: () => 0,
  decide: (_record, attempt) => ({
    decision: 'terminal',
    failureClass: attempt.failureClass,
    strategy: 'immediate',
    reason: 'non-retryable failure class',
    delayMs: 0,
    attempt: 0,
    maxAttempts: 0,
  }),
};

export const backoffStrategy: RetryStrategy = {
  name: 'exponential-backoff',
  supports: ['network', 'provider_unavailable', 'rate_limited'],
  backoff: (attempt) => exponential(attempt, MINUTE, HOUR) + jitter(attempt, 1000),
  decide: (record, attempt) => {
    const next = (record?.attempt ?? 0) + 1;
    const maxAttempts = record?.maxAttempts ?? 6;
    if (next > maxAttempts) {
      return {
        decision: 'terminal',
        failureClass: attempt.failureClass,
        strategy: 'exponential-backoff',
        reason: 'attempt budget exhausted',
        delayMs: 0,
        attempt: next,
        maxAttempts,
      };
    }
    return {
      decision: 'retry',
      failureClass: attempt.failureClass,
      strategy: 'exponential-backoff',
      reason: 'transient failure',
      delayMs: backoffStrategy.backoff(next),
      attempt: next,
      maxAttempts,
    };
  },
};

export const stepUpStrategy: RetryStrategy = {
  name: 'authentication-step-up',
  supports: ['authentication_required'],
  backoff: (attempt) => exponential(attempt, 15 * MINUTE, DAY),
  decide: (record, attempt) => {
    const next = (record?.attempt ?? 0) + 1;
    const maxAttempts = record?.maxAttempts ?? 2;
    if (next > maxAttempts) {
      return {
        decision: 'terminal',
        failureClass: attempt.failureClass,
        strategy: 'authentication-step-up',
        reason: 'authentication not completed before deadline',
        delayMs: 0,
        attempt: next,
        maxAttempts,
      };
    }
    return {
      decision: 'retry',
      failureClass: attempt.failureClass,
      strategy: 'authentication-step-up',
      reason: 'customer action required',
      delayMs: stepUpStrategy.backoff(next),
      attempt: next,
      maxAttempts,
    };
  },
};

export const dunningStrategy: RetryStrategy = {
  name: 'card-dunning',
  supports: ['card_declined', 'insufficient_funds', 'expired_card'],
  backoff: (attempt) => exponential(attempt, DAY, 7 * DAY),
  decide: (record, attempt) => {
    const next = (record?.attempt ?? 0) + 1;
    const maxAttempts = record?.maxAttempts ?? 4;
    if (attempt.failureClass === 'expired_card') {
      return {
        decision: 'terminal',
        failureClass: attempt.failureClass,
        strategy: 'card-dunning',
        reason: 'expired cards require updated credentials',
        delayMs: 0,
        attempt: next,
        maxAttempts,
      };
    }
    if (attempt.errorCode === 'do_not_honor' || next > maxAttempts) {
      return {
        decision: 'terminal',
        failureClass: attempt.failureClass,
        strategy: 'card-dunning',
        reason: 'hard decline or attempt budget exhausted',
        delayMs: 0,
        attempt: next,
        maxAttempts,
      };
    }
    return {
      decision: 'retry',
      failureClass: attempt.failureClass,
      strategy: 'card-dunning',
      reason: 'soft decline',
      delayMs: dunningStrategy.backoff(next),
      attempt: next,
      maxAttempts,
    };
  },
};

export const suppressionStrategy: RetryStrategy = {
  name: 'suppressed',
  supports: ['fraud', 'invalid_request'],
  backoff: () => 0,
  decide: (_record, attempt) => ({
    decision: 'ignore',
    failureClass: attempt.failureClass,
    strategy: 'suppressed',
    reason: 'must not be retried',
    delayMs: 0,
    attempt: 0,
    maxAttempts: 0,
  }),
};

export const DEFAULT_PAYMENT_RETRY_STRATEGIES: readonly RetryStrategy[] = [
  backoffStrategy,
  stepUpStrategy,
  dunningStrategy,
  suppressionStrategy,
  immediateStrategy,
];

/** Deterministic strategy dispatch: first matching strategy wins. */
export function dispatchRetryStrategy(
  attempt: PaymentRetryAttempt,
  strategies: readonly RetryStrategy[] = DEFAULT_PAYMENT_RETRY_STRATEGIES,
): RetryStrategy {
  return (
    strategies.find((strategy) => strategy.supports.includes(attempt.failureClass)) ??
    immediateStrategy
  );
}

export function validatePaymentRetryAttempt(attempt: PaymentRetryAttempt): void {
  if (!attempt || typeof attempt !== 'object') {
    throw new PaymentRetryError('attempt is required', 'INVALID_ATTEMPT');
  }
  if (!attempt.paymentId || !attempt.userId || !attempt.idempotencyKey) {
    throw new PaymentRetryError(
      'paymentId, userId and idempotencyKey are required',
      'INVALID_ATTEMPT',
    );
  }
  if (Number.isNaN(Date.parse(attempt.occurredAt))) {
    throw new PaymentRetryError('occurredAt must be an ISO timestamp', 'INVALID_ATTEMPT');
  }
}

export function validatePaymentRetryRecord(record: PaymentRetryRecord): void {
  if (record.schemaVersion !== PAYMENT_RETRY_SCHEMA_VERSION) {
    throw new PaymentRetryError(
      `unsupported payment retry schema: ${String(record.schemaVersion)}`,
      'UNSUPPORTED_SCHEMA',
    );
  }
  if (
    !record.id ||
    !record.paymentId ||
    !record.idempotencyKey ||
    !Number.isInteger(record.attempt) ||
    record.attempt < 0
  ) {
    throw new PaymentRetryError('malformed retry record', 'INVALID_RECORD');
  }
}

/** Monotonic-merge helper used by the durable store. */
export function mergePaymentRetryRecords(
  current: PaymentRetryRecord | undefined,
  next: PaymentRetryRecord,
): PaymentRetryRecord {
  if (!current) {
    validatePaymentRetryRecord(next);
    return next;
  }
  validatePaymentRetryRecord(current);
  validatePaymentRetryRecord(next);
  if (current.idempotencyKey !== next.idempotencyKey) {
    throw new PaymentRetryError(
      'idempotency key cannot change for a retry record',
      'IDEMPOTENCY_CONFLICT',
    );
  }
  const terminal = current.status === 'succeeded' || current.status === 'terminal';
  return {
    ...next,
    id: current.id,
    idempotencyKey: current.idempotencyKey,
    status: terminal ? current.status : next.status,
    attempt: Math.max(current.attempt, next.attempt),
    updatedAt:
      Date.parse(next.updatedAt) > Date.parse(current.updatedAt)
        ? next.updatedAt
        : current.updatedAt,
  };
}

export interface PaymentRetryPersistence {
  load(paymentId: string): Promise<PaymentRetryRecord | undefined>;
  save(record: PaymentRetryRecord): Promise<PaymentRetryRecord>;
  findByIdempotencyKey(key: string): Promise<PaymentRetryRecord | undefined>;
}

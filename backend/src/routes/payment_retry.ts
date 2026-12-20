/**
 * Payment-retry route facade.
 *
 * Request parsing and HTTP concerns stay here; all retry decisions are
 * dispatched through the strategy catalogue in
 * `backend/prisma/payment_retry`. An injected `PaymentRetryPersistence`
 * adapter keeps the route testable without a live Prisma client.
 */

import {
  DEFAULT_PAYMENT_RETRY_STRATEGIES,
  mergePaymentRetryRecords,
  PaymentRetryError,
  PAYMENT_RETRY_SCHEMA_VERSION,
  validatePaymentRetryAttempt,
  type PaymentRetryAttempt,
  type PaymentRetryObservability,
  type PaymentRetryOutcome,
  type PaymentRetryPersistence,
  type PaymentRetryRecord,
  type RetryStrategy,
} from '../../prisma/payment_retry';

export interface PaymentRetryRouteDeps {
  readonly persistence: PaymentRetryPersistence;
  readonly strategies?: readonly RetryStrategy[];
  readonly observability?: PaymentRetryObservability;
  readonly now?: () => Date;
}

export interface PaymentRetryRequestBody {
  readonly paymentId: string;
  readonly userId: string;
  readonly failureClass: PaymentRetryAttempt['failureClass'];
  readonly errorCode?: string;
  readonly idempotencyKey: string;
  readonly occurredAt?: string;
  /** Optional caller-supplied attempt budget. */
  readonly maxAttempts?: number;
}

export interface PaymentRetryResponse {
  readonly httpStatus: number;
  readonly body:
    | {
        readonly ok: true;
        readonly outcome: PaymentRetryOutcome;
        readonly record: PaymentRetryRecord;
      }
    | {
        readonly ok: false;
        readonly error: {
          readonly code: string;
          readonly message: string;
          readonly retryable: boolean;
        };
      };
}

export const VALID_FAILURE_CLASSES: readonly PaymentRetryAttempt['failureClass'][] = [
  'card_declined',
  'insufficient_funds',
  'expired_card',
  'authentication_required',
  'rate_limited',
  'network',
  'provider_unavailable',
  'fraud',
  'invalid_request',
] as const;

export function isPaymentRetryRequestBody(
  value: unknown,
): value is PaymentRetryRequestBody {
  if (!value || typeof value !== 'object') return false;
  const body = value as Partial<PaymentRetryRequestBody>;
  return (
    typeof body.paymentId === 'string' &&
    body.paymentId.length > 0 &&
    typeof body.userId === 'string' &&
    body.userId.length > 0 &&
    typeof body.idempotencyKey === 'string' &&
    body.idempotencyKey.length > 0 &&
    VALID_FAILURE_CLASSES.includes(body.failureClass as PaymentRetryAttempt['failureClass'])
  );
}

export class PaymentRetryDispatcher {
  private readonly strategies: readonly RetryStrategy[];
  private readonly persistence: PaymentRetryPersistence;
  private readonly observability?: PaymentRetryObservability;
  private readonly now: () => Date;

  constructor(deps: PaymentRetryRouteDeps) {
    this.persistence = deps.persistence;
    this.strategies = deps.strategies ?? DEFAULT_PAYMENT_RETRY_STRATEGIES;
    this.observability = deps.observability;
    this.now = deps.now ?? (() => new Date());
  }

  /** Dispatch one attempt to the matching strategy and persist the outcome. */
  async dispatch(body: PaymentRetryRequestBody): Promise<PaymentRetryResponse> {
    const startedAt = this.now().getTime();
    if (!isPaymentRetryRequestBody(body)) {
      return this.failure(
        new PaymentRetryError('invalid payment retry request body', 'INVALID_ATTEMPT'),
      );
    }

    const attempt: PaymentRetryAttempt = {
      paymentId: body.paymentId,
      userId: body.userId,
      failureClass: body.failureClass,
      errorCode: body.errorCode,
      idempotencyKey: body.idempotencyKey,
      occurredAt: body.occurredAt ?? this.now().toISOString(),
    };

    try {
      validatePaymentRetryAttempt(attempt);
      const existingByKey = await this.persistence.findByIdempotencyKey(
        attempt.idempotencyKey,
      );
      if (
        existingByKey &&
        (existingByKey.paymentId !== attempt.paymentId ||
          existingByKey.userId !== attempt.userId)
      ) {
        throw new PaymentRetryError(
          'idempotency key belongs to another payment/user',
          'IDEMPOTENCY_CONFLICT',
        );
      }

      const current = await this.persistence.load(attempt.paymentId);
      if (current) {
        if (current.idempotencyKey !== attempt.idempotencyKey) {
          throw new PaymentRetryError(
            'idempotency key does not match stored retry record',
            'IDEMPOTENCY_CONFLICT',
          );
        }
        if (current.status === 'succeeded' || current.status === 'terminal') {
          return this.failure(
            new PaymentRetryError(
              'payment retry is already in a terminal state',
              'INVALID_RECORD',
            ),
          );
        }
      }

      const strategy =
        this.strategies.find((candidate) =>
          candidate.supports.includes(attempt.failureClass),
        ) ?? this.strategies.find((candidate) => candidate.name === 'immediate');
      if (!strategy) {
        throw new PaymentRetryError(
          `no retry strategy for ${attempt.failureClass}`,
          'NO_STRATEGY',
        );
      }
      const boundedCurrent =
        body.maxAttempts !== undefined && current === undefined
          ? this.withBudget(current, body.maxAttempts)
          : current;
      const outcome = strategy.decide(boundedCurrent, attempt);
      this.observability?.log?.({
        level: 'info',
        event: 'payment_retry.dispatch',
        paymentId: attempt.paymentId,
        details: {
          failureClass: attempt.failureClass,
          strategy: strategy.name,
          decision: outcome.decision,
        },
      });
      this.observability?.metric?.({
        name: 'payment_retry.attempts',
        value: 1,
        tags: { failureClass: attempt.failureClass, strategy: strategy.name },
      });

      const terminal = outcome.decision !== 'retry';
      const nowIso = this.now().toISOString();
      const next: PaymentRetryRecord = {
        id: current?.id ?? `retry_${attempt.paymentId}`,
        paymentId: attempt.paymentId,
        userId: attempt.userId,
        idempotencyKey: attempt.idempotencyKey,
        failureClass: attempt.failureClass,
        status: terminal ? 'terminal' : 'scheduled',
        attempt: outcome.attempt,
        maxAttempts: outcome.maxAttempts,
        lastAttemptAt: attempt.occurredAt,
        nextAttemptAt: terminal
          ? undefined
          : new Date(this.now().getTime() + outcome.delayMs).toISOString(),
        lastError: terminal ? outcome.reason : undefined,
        updatedAt: nowIso,
        schemaVersion: PAYMENT_RETRY_SCHEMA_VERSION,
      };

      let record: PaymentRetryRecord;
      try {
        record = mergePaymentRetryRecords(current, next);
        await this.persistence.save(record);
      } catch (error) {
        const failure =
          error instanceof PaymentRetryError
            ? error
            : new PaymentRetryError(
                `failed to persist retry record: ${
                  error instanceof Error ? error.message : String(error)
                }`,
                'PERSIST_FAILED',
                true,
              );
        this.observability?.log?.({
          level: 'error',
          event: 'payment_retry.persist.failed',
          paymentId: attempt.paymentId,
          details: { code: failure.code, message: failure.message },
        });
        this.observability?.trace?.({
          operation: 'payment_retry.persist',
          paymentId: attempt.paymentId,
          durationMs: this.now().getTime() - startedAt,
          status: 'error',
        });
        throw failure;
      }

      this.observability?.log?.({
        level: 'info',
        event: terminal ? 'payment_retry.terminal' : 'payment_retry.scheduled',
        paymentId: attempt.paymentId,
        details: {
          strategy: strategy.name,
          decision: outcome.decision,
          nextAttemptAt: record.nextAttemptAt,
        },
      });
      this.observability?.metric?.({
        name: terminal ? 'payment_retry.terminal' : 'payment_retry.scheduled',
        value: 1,
        tags: { strategy: strategy.name, failureClass: attempt.failureClass },
      });
      this.observability?.metric?.({
        name: 'payment_retry.dispatch.duration_ms',
        value: this.now().getTime() - startedAt,
        tags: { strategy: strategy.name },
      });
      this.observability?.trace?.({
        operation: 'payment_retry.dispatch',
        paymentId: attempt.paymentId,
        durationMs: this.now().getTime() - startedAt,
        status: 'ok',
      });

      return { httpStatus: 200, body: { ok: true, outcome, record } };
    } catch (error) {
      if (error instanceof PaymentRetryError) return this.failure(error);
      return this.failure(
        new PaymentRetryError(
          error instanceof Error ? error.message : String(error),
          'PERSIST_FAILED',
          true,
        ),
      );
    }
  }

  private withBudget(
    current: PaymentRetryRecord | undefined,
    maxAttempts: number,
  ): PaymentRetryRecord | undefined {
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) return current;
    if (current) return { ...current, maxAttempts };
    return {
      id: 'preview',
      paymentId: '',
      userId: '',
      idempotencyKey: '',
      failureClass: 'network',
      status: 'pending',
      attempt: 0,
      maxAttempts,
      updatedAt: this.now().toISOString(),
      schemaVersion: PAYMENT_RETRY_SCHEMA_VERSION,
    };
  }

  private failure(error: PaymentRetryError): PaymentRetryResponse {
    this.observability?.log?.({
      level: 'warn',
      event: 'payment_retry.terminal',
      paymentId: 'unknown',
      details: { code: error.code, message: error.message },
    });
    return {
      httpStatus: error.code === 'INVALID_ATTEMPT' ? 400 : 409,
      body: {
        ok: false,
        error: {
          code: error.code,
          message: error.message,
          retryable: error.retryable,
        },
      },
    };
  }
}

/** Express-compatible handler factory. */
export function createPaymentRetryHandler(deps: PaymentRetryRouteDeps) {
  const dispatcher = new PaymentRetryDispatcher(deps);
  return async (req: { body?: unknown }, res: {
    status(code: number): { json(payload: unknown): void };
  }): Promise<void> => {
    const body = isPaymentRetryRequestBody(req.body)
      ? req.body
      : ({} as PaymentRetryRequestBody);
    const response = await dispatcher.dispatch(body);
    res.status(response.httpStatus).json(response.body);
  };
}

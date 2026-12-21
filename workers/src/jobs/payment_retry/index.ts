/**
 * Payment retry worker job with webhook fan-out (issue #2425).
 *
 * Decides whether a failed payment is retryable, computes the next attempt
 * delay, and fans out a webhook notification to every registered endpoint.
 * Fan-out uses partial-failure semantics: individual endpoint failures are
 * recorded but do not abort the remaining deliveries.
 */

import {
  decideRetry,
  normalizeFailureReason,
  type PaymentFailureReason,
  type RetryDecision,
} from '../../../../backend/src/services/payment_retry/index';

export {
  decideRetry,
  normalizeFailureReason,
  type PaymentFailureReason,
  type RetryDecision,
};

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export type PaymentRetryJobErrorCode =
  | 'INVALID_PAYLOAD'
  | 'RETRY_FAILED'
  | 'WEBHOOK_FAILED'
  | 'PARTIAL_FAILURE';

export class PaymentRetryJobError extends Error {
  readonly code: PaymentRetryJobErrorCode;

  constructor(code: PaymentRetryJobErrorCode, message: string) {
    super(message);
    this.name = 'PaymentRetryJobError';
    this.code = code;
    Object.setPrototypeOf(this, PaymentRetryJobError.prototype);
  }
}

// ---------------------------------------------------------------------------
// Observability
// ---------------------------------------------------------------------------

export interface PaymentRetryJobLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface PaymentRetryJobMetrics {
  increment(name: string, value?: number, tags?: Record<string, string>): void;
  histogram?(name: string, value: number, tags?: Record<string, string>): void;
}

// ---------------------------------------------------------------------------
// Webhook interfaces
// ---------------------------------------------------------------------------

export interface WebhookEndpoint {
  /** Unique identifier for this endpoint. */
  id: string;
  /** Delivery URL. */
  url: string;
  /** Optional secret for HMAC signing (not enforced by this job). */
  secret?: string;
}

export interface WebhookDeliveryResult {
  endpointId: string;
  url: string;
  ok: boolean;
  statusCode?: number;
  error?: string;
  durationMs: number;
}

export interface WebhookDispatcher {
  dispatch(
    endpoint: WebhookEndpoint,
    payload: Record<string, unknown>,
  ): Promise<{ statusCode: number }>;
}

// ---------------------------------------------------------------------------
// Job interfaces
// ---------------------------------------------------------------------------

export interface PaymentRetryJobPayload {
  subscriptionId: string;
  invoiceId: string;
  failureReason: string;
  attempt: number;
  amountCents?: number;
  currency?: string;
}

export interface PaymentRetryJobResult {
  ok: boolean;
  status: 'scheduled' | 'terminal' | 'partial' | 'failed';
  subscriptionId?: string;
  invoiceId?: string;
  decision?: RetryDecision;
  webhookResults?: WebhookDeliveryResult[];
  webhookSucceeded?: number;
  webhookFailed?: number;
  error?: string;
  code?: PaymentRetryJobErrorCode;
}

export interface PaymentRetryJobDeps {
  endpoints: WebhookEndpoint[];
  dispatcher: WebhookDispatcher;
  logger?: PaymentRetryJobLogger;
  metrics?: PaymentRetryJobMetrics;
  now?: () => number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new PaymentRetryJobError('INVALID_PAYLOAD', `${field} must be a non-empty string`);
  }
  return value.trim();
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new PaymentRetryJobError('INVALID_PAYLOAD', `${field} must be a positive integer`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Fan-out delivery
// ---------------------------------------------------------------------------

async function deliverToEndpoint(
  endpoint: WebhookEndpoint,
  webhookPayload: Record<string, unknown>,
  dispatcher: WebhookDispatcher,
  now: () => number,
): Promise<WebhookDeliveryResult> {
  const start = now();
  try {
    const response = await dispatcher.dispatch(endpoint, webhookPayload);
    return {
      endpointId: endpoint.id,
      url: endpoint.url,
      ok: response.statusCode >= 200 && response.statusCode < 300,
      statusCode: response.statusCode,
      durationMs: now() - start,
    };
  } catch (error) {
    return {
      endpointId: endpoint.id,
      url: endpoint.url,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: now() - start,
    };
  }
}

// ---------------------------------------------------------------------------
// Job entry point
// ---------------------------------------------------------------------------

/**
 * Decides retry policy and fans out the event to all registered webhook
 * endpoints. Individual endpoint failures are recorded; the job is `partial`
 * when at least one endpoint succeeded and at least one failed.
 */
export async function runPaymentRetryJob(
  payload: PaymentRetryJobPayload,
  deps: PaymentRetryJobDeps,
): Promise<PaymentRetryJobResult> {
  let subscriptionId = 'unknown';
  let invoiceId = 'unknown';
  const now = deps.now ?? Date.now;

  try {
    subscriptionId = requireString(payload?.subscriptionId, 'subscriptionId');
    invoiceId = requireString(payload?.invoiceId, 'invoiceId');
    const attempt = requirePositiveInt(payload?.attempt, 'attempt');

    const reason = normalizeFailureReason(payload?.failureReason);
    const decision = decideRetry({ attempt, reason });

    deps.logger?.info('payment_retry.job_decided', {
      subscriptionId,
      invoiceId,
      attempt,
      reason,
      retryable: decision.retryable,
      terminal: decision.terminal,
      nextDelayMs: decision.nextDelayMs,
    });
    deps.metrics?.increment('payment_retry.job_decided_total', 1, {
      reason,
      terminal: String(decision.terminal),
    });

    // Build webhook payload once and fan it out to all endpoints.
    const webhookPayload: Record<string, unknown> = {
      event: 'payment.retry_scheduled',
      subscriptionId,
      invoiceId,
      attempt,
      reason,
      retryable: decision.retryable,
      terminal: decision.terminal,
      nextDelayMs: decision.nextDelayMs,
      ...(payload.amountCents !== undefined ? { amountCents: payload.amountCents } : {}),
      ...(payload.currency !== undefined ? { currency: payload.currency } : {}),
    };

    const webhookResults = await Promise.all(
      deps.endpoints.map((endpoint) =>
        deliverToEndpoint(endpoint, webhookPayload, deps.dispatcher, now),
      ),
    );

    const succeeded = webhookResults.filter((r) => r.ok).length;
    const failed = webhookResults.filter((r) => !r.ok).length;

    if (failed > 0) {
      for (const failure of webhookResults.filter((r) => !r.ok)) {
        deps.logger?.warn('payment_retry.webhook_failed', {
          subscriptionId,
          invoiceId,
          endpointId: failure.endpointId,
          error: failure.error,
          statusCode: failure.statusCode,
        });
      }
      deps.metrics?.increment('payment_retry.webhook_failed_total', failed);
    }
    if (succeeded > 0) {
      deps.metrics?.increment('payment_retry.webhook_delivered_total', succeeded);
    }

    const hasPartialFailure = succeeded > 0 && failed > 0;
    const allFailed = deps.endpoints.length > 0 && succeeded === 0 && failed > 0;

    if (allFailed) {
      deps.logger?.error('payment_retry.all_webhooks_failed', { subscriptionId, invoiceId, failed });
      deps.metrics?.increment('payment_retry.job_failed_total', 1, { code: 'WEBHOOK_FAILED' });
      return {
        ok: false,
        status: 'failed',
        subscriptionId,
        invoiceId,
        decision,
        webhookResults,
        webhookSucceeded: succeeded,
        webhookFailed: failed,
        code: 'WEBHOOK_FAILED',
        error: `All ${failed} webhook(s) failed`,
      };
    }

    const status = decision.terminal ? 'terminal' : hasPartialFailure ? 'partial' : 'scheduled';
    deps.logger?.info('payment_retry.job_completed', {
      subscriptionId,
      invoiceId,
      status,
      webhookSucceeded: succeeded,
      webhookFailed: failed,
    });
    deps.metrics?.increment('payment_retry.job_completed_total', 1, { status });

    return {
      ok: true,
      status,
      subscriptionId,
      invoiceId,
      decision,
      webhookResults,
      webhookSucceeded: succeeded,
      webhookFailed: failed,
      ...(hasPartialFailure ? { code: 'PARTIAL_FAILURE' } : {}),
    };
  } catch (error) {
    const code =
      error instanceof PaymentRetryJobError ? error.code : 'RETRY_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    deps.logger?.error('payment_retry.job_failed', { subscriptionId, invoiceId, code, message });
    deps.metrics?.increment('payment_retry.job_failed_total', 1, { code });
    return { ok: false, status: 'failed', subscriptionId, invoiceId, error: message, code };
  }
}
